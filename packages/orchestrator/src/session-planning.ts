import {
  parseContract,
  type CandidateCase,
  type Criterion,
  type SessionDecision,
} from '@localqa/contracts';
import { displayUrl, validateTarget, DomainError } from '@localqa/domain';
import { hashPayload } from '@localqa/storage';
import type { RetestTarget } from './session-retests.js';
import { writeReconciliationNote, type CaseWriteHold } from './write-safety.js';

export type SessionSource = {
  kind: Criterion['sourceKind'];
  ref: string;
  text: string;
};
export type PlannedSessionCase = CandidateCase & {
  entryUrl: string;
  /** The earlier finding (marked fixed) this case re-checks. */
  retestOf?: string;
};
export type PlannerEntryPoint = 'create' | 'export' | 'import' | 'detail';
export const KNOWN_PAGE_FACTS_MAX = 8;
// Keep the original page budget, with a small allowance for coverage hints.
export const KNOWN_PAGE_FACTS_BASE_BYTES = 2_180;
export const KNOWN_PAGE_FACTS_MAX_BYTES = KNOWN_PAGE_FACTS_BASE_BYTES + 512;
export const KNOWN_PAGE_FACTS_TTL_MS = 6 * 60 * 60 * 1000;
export interface PlannerPageFact {
  pageKey: string;
  title: string;
  observedAt: string;
  stateVersion: number;
  stale: boolean;
  listTotal?: number;
  pageCount?: number;
  pageSize?: number;
  entryPointsObserved: PlannerEntryPoint[];
  observationTruncated: boolean;
  recentCoverage?: { tested: number; passed: string[] };
  lastBlocked?: {
    title: string;
    reasonCode: string;
    at: string;
    entryPoint?: PlannerEntryPoint;
  };
}

export interface PlanningContext {
  targetUrl: string;
  allowedOrigins: readonly string[];
  protectedOrigins: readonly string[];
  remainingCases: number;
  remainingPages: number;
  maxActionsPerCase?: number;
  sources: readonly SessionSource[];
  existingCases: readonly (CandidateCase & { entryUrl?: string })[];
  exploredUrls: readonly string[];
  /** Signed-out exploration is a separate observation state. */
  signedOutExploredUrls?: readonly string[];
  /** URLs present in the projected plan context when the response is reviewed. */
  attachedObservationUrls?: readonly string[];
  /** Running/queued explores reserve budget but are not yet explored. */
  pendingExploreTargets?: readonly { url: string; signedOut: boolean }[];
  imageInput?: boolean;
  /** Short-lived page facts from platform snapshots, advisory only. */
  knownPageFacts?: readonly PlannerPageFact[];
  retestFindings?: readonly RetestTarget[];
  /** Earlier findings this session already has a retest case for. */
  claimedRetests?: readonly string[];
  /** Canonical same-run merge relations, resolved by the server before review. */
  retestFindingAliases?: Readonly<Record<string, string>>;
  /** Current admission holds, including explicit IDs not offered by the planner. */
  retestWriteHolds?: Readonly<Record<string, CaseWriteHold>>;
  /** Only explicit reproduce sessions apply an omitted-link admission guard. */
  dedicatedRetestFindingIds?: readonly string[];
  /** Explore targets this session no longer dispatches (see exploreStopLosses). */
  exploreStopLoss?: readonly ExploreStopLoss[];
}
/**
 * An explore target (address plus signed-in/out) whose last explores all
 * failed with the same non-transient reason and produced no page. The session
 * does not dispatch it again: a crashed shared browser or an open credential
 * breaker answers every such explore at once, and re-planning only repeats it.
 */
export interface ExploreStopLoss {
  /** displayUrl of the explore entry. */
  url: string;
  signedOut: boolean;
  /** The reason code the consecutive failures share. */
  reasonCode: string;
  /** How many explores in a row failed with that reason and no page. */
  failures: number;
  /** The latest failure in words, scrubbed and bounded, when one was given. */
  detail: string | null;
}
/** Every review note that refuses a stopped explore starts with this. */
export const EXPLORE_STOP_LOSS_NOTE_PREFIX = '探索已止损：';
const stopLossTarget = (target: ExploreStopLoss) =>
  `${target.url.length > 300 ? `${target.url.slice(0, 300)}…` : target.url}${target.signedOut ? '（未登录）' : ''}`;
export function exploreStopLossNote(target: ExploreStopLoss): string {
  return `${EXPLORE_STOP_LOSS_NOTE_PREFIX}${stopLossTarget(target)} 已连续 ${target.failures} 次因 ${target.reasonCode} 失败且没有取得页面，本会话不再派发该探索。`;
}
/** The gap recorded when a session with no case and no observation stops
 * planning because its explore targets keep failing. */
export function exploreStopLossFinishGap(
  targets: readonly ExploreStopLoss[],
): string {
  const items = targets.map(
    (target) =>
      `${stopLossTarget(target)} 连续 ${target.failures} 次 ${target.reasonCode}${target.detail ? `（${target.detail.slice(0, 120)}）` : ''}`,
  );
  return `探索止损收尾：本会话还没有用例和页面观察，以下探索目标连续以相同原因失败、没有取得任何页面：${items.join('；')}。平台不再重新规划，直接收尾；请排除上述原因（如执行浏览器不可用、认证配置已暂停）后重新发起运行。`;
}
const normalize = (text: string) =>
  text.trim().replace(/\s+/g, ' ').toLowerCase();

function plannerTokenPathSegment(segment: string): boolean {
  let value = segment;
  try {
    value = decodeURIComponent(segment);
  } catch {
    // Keep malformed encoded path segments as displayed.
  }
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      value,
    ) ||
    /^[0-9a-f]{32,}$/iu.test(value) ||
    /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/u.test(value)
  )
    return true;
  return value
    .split(/[-_.~]/)
    .some(
      (part) =>
        part.length >= 20 &&
        /^[A-Za-z0-9+/=]+$/u.test(part) &&
        /[0-9]/u.test(part) &&
        /[A-Za-z]/u.test(part),
    );
}

function knownPageFor(
  value: string,
  facts: readonly PlannerPageFact[] = [],
): PlannerPageFact | undefined {
  try {
    const parsed = new URL(displayUrl(value));
    const full = `${parsed.origin}${parsed.pathname
      .split('/')
      .map((segment) =>
        plannerTokenPathSegment(segment) ? '[redacted]' : segment,
      )
      .join('/')}`;
    if (full.length > 200) return undefined;
    return facts.find((fact) => fact.pageKey === full && !fact.stale);
  } catch {
    return undefined;
  }
}

type PageFactCandidate = {
  title: string;
  summary: string;
  outline: readonly string[];
  criteria: readonly {
    description: string;
    sourceKind?: Criterion['sourceKind'];
    sourceRef?: string;
    sourceQuote?: string;
  }[];
};

function candidateText(candidate: PageFactCandidate): string {
  return [
    candidate.title,
    candidate.summary,
    ...candidate.outline,
    ...candidate.criteria.map((item) => item.description),
  ]
    .join('\n')
    .toLowerCase();
}

const ENTRY_EXISTENCE_CRITERION =
  /(入口|控件).*(是否存在|有无|是否可见|能否看到|未观察到)/iu;
const ENTRY_CHECK_SIDE_EFFECT =
  /(?:创建|新增|添加|保存|删除|编辑|提交).{0,12}(?:记录|数据|用户|条目|成功|完成)|(?:导出|下载|导入|上传).{0,12}(?:文件|数据|成功|完成)|(?:填写|输入).{0,12}(?:名称|标题|内容|记录|数据|文件)|(?:点击|选择|click|press).{0,12}(?:新增|新建|创建|添加|导出|下载|导入|上传)|\b(?:fill|submit|save|delete|download|upload)\b/iu;

function isEntryExistenceCheck(candidate: PageFactCandidate): boolean {
  return (
    candidate.criteria.length > 0 &&
    candidate.criteria.every((criterion) =>
      ENTRY_EXISTENCE_CRITERION.test(criterion.description),
    ) &&
    !ENTRY_CHECK_SIDE_EFFECT.test(candidateText(candidate))
  );
}

function userRequested(
  candidate: PageFactCandidate,
  pattern: RegExp,
  sources: readonly SessionSource[],
): boolean {
  return candidate.criteria.some((criterion) => {
    if (criterion.sourceKind !== 'user_spec' || !criterion.sourceRef)
      return false;
    const source = sources.find(
      (item) => item.kind === 'user_spec' && item.ref === criterion.sourceRef,
    );
    const quote = criterion.sourceQuote?.trim();
    return Boolean(
      quote && source?.text.includes(quote) && pattern.test(quote),
    );
  });
}

function knownFactRejection(
  candidate: PageFactCandidate,
  fact: PlannerPageFact | undefined,
  confirmationAlreadyPlanned: Set<string>,
  sources: readonly SessionSource[],
  existingCases: PlanningContext['existingCases'],
  facts: readonly PlannerPageFact[],
): string | null {
  if (!fact) return null;
  const text = candidateText(candidate);
  const title = normalize(candidate.title);
  const pagination =
    /分页|翻页|上一页|下一页|第\s*\d+\s*页|pagination|next page|previous page/iu;
  const sample =
    /按样本|现有记录|查看详情|打开详情|记录详情|详情核对|详情检查|详情页|组合查询|样本查询|查询结果|筛选结果|查询匹配|详情一致|detail/iu;
  const emptyCheck =
    /空列表|空态|暂无数据|零条|查询控件.*可用|列表.*正常显示/iu;
  const entryTypes: PlannerEntryPoint[] = [];
  if (/(新增|新建|创建|添加|crud|\b(?:create|new|add)\b)/iu.test(text))
    entryTypes.push('create');
  if (/(导出|下载|\b(?:export|download)\b)/iu.test(text))
    entryTypes.push('export');
  if (/(导入|上传|\b(?:import|upload)\b)/iu.test(text))
    entryTypes.push('import');
  const missingEntries = entryTypes.filter(
    (entryType) => !fact.entryPointsObserved.includes(entryType),
  );
  const entryPattern =
    /(新增|新建|创建|添加|crud|\b(?:create|new|add)\b|编辑.*删除|导出|下载|\b(?:export|download)\b|导入|上传|\b(?:import|upload)\b)/iu;
  const requiresEntry = entryTypes.length > 0;
  const entryType = missingEntries[0];
  const entryObserved = requiresEntry && missingEntries.length === 0;
  const dataNowAvailable =
    (sample.test(text) && (fact.listTotal ?? 0) > 0) ||
    (pagination.test(text) && (fact.pageCount ?? 0) > 1);
  if (
    fact.lastBlocked &&
    normalize(fact.lastBlocked.title) === title &&
    !userRequested(candidate, /./u, sources) &&
    !entryObserved &&
    !dataNowAvailable
  )
    return `最近一次在 ${fact.lastBlocked.at} 因 ${fact.lastBlocked.reasonCode} 受阻，未安排重复用例。`;
  // One page still has records to open or search; only an empty list
  // lacks samples, and only paging needs a second page.
  if (
    (fact.listTotal === 0 || fact.pageCount === 1) &&
    pagination.test(text) &&
    !userRequested(candidate, pagination, sources)
  )
    return `最近观察到该页${fact.listTotal === 0 ? '为 0 条记录' : '只有 1 页'}，无法翻页；本轮未安排，缺口已记录。`;
  if (
    fact.listTotal === 0 &&
    sample.test(text) &&
    !emptyCheck.test(text) &&
    !userRequested(candidate, sample, sources)
  )
    return '最近观察到该页为 0 条记录，没有样本可供查询或核对详情；本轮未安排，缺口已记录。';

  if (!requiresEntry || !entryType) return null;
  if (
    fact.lastBlocked &&
    missingEntries.some((entry) => fact.lastBlocked!.entryPoint === entry) &&
    !userRequested(candidate, entryPattern, sources)
  )
    return `最近一次同页${entryType}流程在 ${fact.lastBlocked.at} 因 ${fact.lastBlocked.reasonCode} 受阻，本轮不重复安排；未覆盖项已记录。`;
  if (entryObserved) return null;
  if (userRequested(candidate, entryPattern, sources)) return null;
  const entryLabel = (entry: PlannerEntryPoint) =>
    entry === 'create'
      ? /(新增|新建|创建|添加|crud|\b(?:create|new|add)\b)/iu
      : entry === 'export'
        ? /(导出|下载|export|download)/iu
        : /(导入|上传|import|upload)/iu;
  const confirmsEntry =
    missingEntries.length > 0 &&
    missingEntries.every((entry) => entryLabel(entry).test(text)) &&
    /(确认|核对|检查|查看).{0,12}(入口|控件)|入口.{0,12}(是否存在|有无|是否可见)/iu.test(
      text,
    );
  const confirmationOnly = isEntryExistenceCheck(candidate);
  const priorConfirmation = existingCases.some((existing) => {
    const existingText = `${existing.title} ${existing.summary} ${existing.outline.join(' ')} ${existing.criteria.map((criterion) => criterion.description).join(' ')}`;
    const priorPage = knownPageFor(existing.entryUrl ?? '', facts);
    return (
      priorPage?.pageKey === fact.pageKey &&
      missingEntries.some((entry) => entryLabel(entry).test(existingText)) &&
      /(?:入口|控件)/.test(existingText) &&
      isEntryExistenceCheck(existing)
    );
  });
  const confirmationKey = fact.pageKey;
  if (
    !confirmsEntry ||
    !confirmationOnly ||
    priorConfirmation ||
    confirmationAlreadyPlanned.has(confirmationKey)
  )
    return `最近可见观察未发现该类入口；${confirmsEntry ? '本轮已安排过入口确认' : '仅允许安排一次入口存在性确认，不安排完整流程'}。未覆盖项已记录。`;
  confirmationAlreadyPlanned.add(confirmationKey);
  return null;
}

const CASE_SCOPE_LINE = /^【范围[：:]([^【】]*)】$/u;
const STACKED_CASE_SCOPE_LINE =
  /^【范围[：:][^【】]*】(?:[\s、，,；;。|｜]*【范围[：:][^【】]*】)+$/u;
const CASE_SCOPE_LIST_SEPARATOR = /[、，,；;|｜]/u;
const OBSERVATION_ONLY_MARKER = '【仅首末观察】';
const OBSERVATION_ONLY_STEP =
  '只用结案观察的当前页面证据核对验收条件，缺证据时保留未验证；不额外调用浏览器工具，操作阶段直接返回 done=true。';
// CaseDefinition.outline includes the platform's prepended Navigate item.
const MAX_PLANNED_OUTLINE_ITEMS = 29;
// Worker charges the initial navigation/observation and the final observation.
const CASE_OBSERVATION_ACTIONS = 2;
// Cold SPA entries can spend one extra observation before the executor starts.
// At cap 2 that refresh leaves no headroom to grant the report capture.
const OBSERVATION_ONLY_ALLOWANCE = CASE_OBSERVATION_ACTIONS + 1;

const firstOutlineLine = (step: string) =>
  /^[^\r\n]*(?:\r\n?|\n|$)/u.exec(step)?.[0] ?? '';
function caseScopeHeader(line: string): 'single' | 'invalid' | undefined {
  const text = line.trim();
  const label = CASE_SCOPE_LINE.exec(text)?.[1];
  if (label !== undefined)
    return label.trim() && !CASE_SCOPE_LIST_SEPARATOR.test(label)
      ? 'single'
      : 'invalid';
  if (STACKED_CASE_SCOPE_LINE.test(text)) return 'invalid';
}

const CASE_ACTION_SEPARATOR = /[\r\n。；;]/u;
const CASE_QUOTE_END: Readonly<Record<string, string>> = {
  '“': '”',
  '‘': '’',
  '「': '」',
  '『': '』',
  '"': '"',
  "'": "'",
  '`': '`',
};

function* caseActionSegments(outline: readonly string[]): Iterable<string> {
  for (const rawStep of outline) {
    const leading = firstOutlineLine(rawStep);
    // A leading "input the following text:" declaration makes the remainder
    // a value, not extra actions. Count the declaration (and any actions
    // before it), but never alter the actual string sent to the executor.
    const step =
      /(?:输入|填写|粘贴)(?:以下|下面|如下)(?:原文|文本|文字|内容)[：:]\s*$/u.test(
        leading,
      )
        ? leading
        : rawStep;
    let start = 0;
    for (let index = 0; index < step.length; index++) {
      const char = step.charAt(index);
      const next = step.charAt(index + 1);
      if (char === '\\' && (next === '\\' || CASE_QUOTE_END[next])) {
        index++;
        continue;
      }
      const close = CASE_QUOTE_END[char];
      // An apostrophe after an English word is not a literal opener. Skip
      // only closed literals so a stray quote cannot hide later actions.
      if (close && (char !== "'" || !/\w/u.test(step.charAt(index - 1)))) {
        let end = index + 1;
        while (end < step.length && step.charAt(end) !== close)
          end += step.charAt(end) === '\\' ? 2 : 1;
        if (end < step.length) {
          index = end;
          continue;
        }
      }
      if (CASE_ACTION_SEPARATOR.test(char)) {
        const part = step.slice(start, index).trim();
        if (part) yield part;
        start = index + 1;
      }
    }
    const part = step.slice(start).trim();
    if (part) yield part;
  }
}

function soleOutlineStep(outline: readonly string[]): string | undefined {
  const steps = outline.map((step) => step.trim()).filter(Boolean);
  return steps.length === 1 ? steps[0] : undefined;
}

/** Estimate an outline after scope removal, without the platform Navigate item. */
export function estimateCaseActions(outline: readonly string[]): number {
  const onlyStep = soleOutlineStep(outline);
  if (
    onlyStep === OBSERVATION_ONLY_MARKER ||
    onlyStep === OBSERVATION_ONLY_STEP
  )
    return OBSERVATION_ONLY_ALLOWANCE;
  return CASE_OBSERVATION_ACTIONS + [...caseActionSegments(outline)].length;
}

/** Exact navigation-only frozen outlines have an explicit step floor. Do not
 * use the general estimate as a lower bound for retries: prose may include
 * branches, optional actions, or expectations rather than tool calls. */
export function minimumNavigationCaseActions(
  outline: readonly string[],
): number | null {
  if (!outline.length) return null;
  const targets = new Set<string>();
  for (const step of outline) {
    const target = /^Navigate (https?:\/\/[^?#\s]+)$/u.exec(step)?.[1];
    if (!target) return null;
    try {
      const url = new URL(target);
      if (url.username || url.password || targets.has(url.href)) return null;
      targets.add(url.href);
    } catch {
      return null;
    }
  }
  // The first stored Navigate is the platform entry, not an extra action.
  return CASE_OBSERVATION_ACTIONS + outline.length - 1;
}

/** Review explicit scope and action estimates, not a semantic parser for prose. */
function reviewCaseOutline(
  proposed: readonly string[],
  maxActions?: number,
): { outline: string[] } | { issue: string } {
  const first = proposed[0] ?? '';
  const leadingLine = firstOutlineLine(first);
  const scope = caseScopeHeader(leadingLine);
  const outline = [...proposed];
  if (scope === 'single') {
    const body = first.slice(leadingLine.length);
    if (body.trim()) outline[0] = body;
    else outline.shift();
  }
  // Only an item's leading line can declare scope. Once the step body starts,
  // a scope-shaped line can be literal input and is left as written.
  if (
    scope === 'invalid' ||
    outline.some((step) => caseScopeHeader(firstOutlineLine(step.trimStart())))
  )
    return {
      issue: '范围声明无效或包含多个目标页面/模块；仅在大纲开头声明一个范围',
    };

  const observationOnly = soleOutlineStep(outline) === OBSERVATION_ONLY_MARKER;
  if (
    !observationOnly &&
    outline.some((step) => step.includes(OBSERVATION_ONLY_MARKER)) &&
    [...caseActionSegments(outline)].includes(OBSERVATION_ONLY_MARKER)
  )
    return { issue: '【仅首末观察】必须是唯一的步骤，不可与其他操作混用' };

  const estimated = estimateCaseActions(outline);
  if (!observationOnly && estimated === CASE_OBSERVATION_ACTIONS)
    return { issue: '缺少可执行步骤；请给出单一目标的实际浏览器动作' };
  if (observationOnly && maxActions !== undefined && estimated > maxActions)
    return {
      issue: `【仅首末观察】需为入口、冷页面补观察和结案观察留 ${estimated} 步，超过单用例动作上限 ${maxActions}`,
    };
  if (maxActions !== undefined && estimated > maxActions)
    return {
      issue: `按大纲估算 ${estimated} 步（含首末观察），超过单用例动作上限 ${maxActions}；请拆成独立小用例，名额不足时记录覆盖缺口`,
    };
  if (observationOnly) return { outline: [OBSERVATION_ONLY_STEP] };
  if (outline.length > MAX_PLANNED_OUTLINE_ITEMS)
    return { issue: '步骤过长，加入入口后超出用例契约上限；请拆成独立小用例' };
  return { outline };
}

export function sessionEntryUrl(
  c: CandidateCase & { entryUrl?: string },
  fallback: string,
): string {
  const navigation = c.outline[0]?.startsWith('Navigate ')
    ? c.outline[0].slice(9)
    : undefined;
  return displayUrl(c.entryUrl ?? navigation ?? fallback);
}
function entryTitleKey(
  c: CandidateCase & { entryUrl?: string },
  fallback: string,
): string {
  return hashPayload({
    entry: sessionEntryUrl(c, fallback),
    requiresLogin: c.requiresLogin !== false,
    title: c.title.replace(/[\s\p{P}]/gu, '').toLowerCase(),
  });
}
export function sessionCaseFingerprint(
  c: CandidateCase & { entryUrl?: string },
  fallback: string,
): string {
  // Stored definitions carry the platform entry in outline[0]; reviewed
  // proposals pass entryUrl separately and may start with a real Navigate.
  const prependedNavigation =
    c.entryUrl === undefined && c.outline[0]?.startsWith('Navigate ');
  return hashPayload({
    entry: sessionEntryUrl(c, fallback),
    requiresLogin: c.requiresLogin !== false,
    preconditions: c.preconditions.map(normalize),
    outline: (prependedNavigation ? c.outline.slice(1) : c.outline).map(
      normalize,
    ),
    criteria: c.criteria.map(({ id: _id, ...criterion }) => ({
      ...criterion,
      description: normalize(criterion.description),
    })),
  });
}
export interface AcceptedSessionDecision {
  action: SessionDecision['action'];
  rationale: string;
  cases: PlannedSessionCase[];
  /** Explored signed in (the default). */
  exploreTargets: string[];
  /** Explored without signing in, because the planner asked for that page. */
  signedOutExploreTargets: string[];
  /** The planner's own gaps followed by the platform's review notes. */
  coverageGaps: string[];
  /** The planner's own gaps only: its current view, replaced every round. */
  plannerGaps?: string[];
  /** What the review dropped or ignored, and why: kept for the report. */
  platformNotes?: string[];
  duplicateFindings?: NonNullable<SessionDecision['duplicateFindings']>;
  retryCaseIds?: string[];
  /** Exact admission subjects deferred solely for an unsettled write. */
  pendingRetestIds?: string[];
  /** Proposed explore targets refused because the session stopped them. */
  stopLossRefused?: ExploreStopLoss[];
  title?: string;
  /** Sensible defaults the planner chose instead of asking. */
  assumptions?: string[];
}
/** Invalid review/retry entries are recorded independently of the rest of the plan. */
export function parseSessionDecision(input: unknown): {
  decision: SessionDecision;
  notes: string[];
} {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { decision: parseContract('SessionDecision', input), notes: [] };
  const {
    duplicateFindings,
    retryCaseIds,
    signedOutExploreTargets,
    assumptions,
    ...base
  } = input as Record<string, unknown>;
  const notes: string[] = [];
  // An over-long or malformed assumption is clipped or dropped with a note; it
  // never invalidates the plan it explains.
  const assumed: string[] = [];
  if (assumptions !== undefined) {
    if (Array.isArray(assumptions)) {
      if (assumptions.length > 5)
        notes.push('assumptions 超过 5 条，超出的条目已忽略。');
      for (const item of assumptions.slice(0, 5))
        if (typeof item === 'string' && item.trim())
          assumed.push(item.trim().slice(0, 300));
    } else {
      notes.push('assumptions 格式无效，已忽略。');
    }
  }
  const entries = (value: unknown, field: string): unknown[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      notes.push(`${field} 格式无效，已忽略。`);
      return [];
    }
    if (value.length > 30)
      notes.push(`${field} 超过 30 条，超出的条目已忽略。`);
    return value.slice(0, 30);
  };
  const duplicates: NonNullable<SessionDecision['duplicateFindings']> = [];
  for (const [index, item] of entries(
    duplicateFindings,
    'duplicateFindings',
  ).entries()) {
    try {
      const entry = parseContract('SessionDuplicateFinding', item);
      if (!entry.reason.trim()) throw new DomainError('VALIDATION_ERROR');
      duplicates.push({
        ...entry,
        findingId: entry.findingId.toLowerCase(),
        sameAs: entry.sameAs.toLowerCase(),
      });
    } catch {
      notes.push(`缺陷合并第 ${index + 1} 条格式无效，已忽略。`);
    }
  }
  const retries: string[] = [];
  for (const [index, item] of entries(retryCaseIds, 'retryCaseIds').entries()) {
    if (
      typeof item === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        item,
      )
    )
      retries.push(item.toLowerCase());
    else notes.push(`用例重跑第 ${index + 1} 条标识无效，已忽略。`);
  }
  // A signed-out target list that is not a plain string array is dropped with a
  // note instead of invalidating the whole round; its URLs are checked against
  // the allowed origins later, like exploreTargets.
  const signedOut: string[] = [];
  if (signedOutExploreTargets !== undefined) {
    if (Array.isArray(signedOutExploreTargets)) {
      if (signedOutExploreTargets.length > 2)
        notes.push('signedOutExploreTargets 超过 2 条，超出的条目已忽略。');
      for (const [index, item] of signedOutExploreTargets
        .slice(0, 2)
        .entries()) {
        if (typeof item === 'string' && item.trim())
          signedOut.push(item.trim());
        else
          notes.push(
            `signedOutExploreTargets 第 ${index + 1} 条不是有效地址，已忽略。`,
          );
      }
    } else {
      notes.push('signedOutExploreTargets 格式无效，已忽略。');
    }
  }
  return {
    decision: parseContract('SessionDecision', {
      ...base,
      ...(signedOut.length ? { signedOutExploreTargets: signedOut } : {}),
      ...(assumed.length ? { assumptions: assumed } : {}),
      duplicateFindings: duplicates,
      retryCaseIds: retries,
    }),
    notes,
  };
}
/** The model may reference old IDs, but only the server validates and applies changes. */
export function reviewSessionProposal(
  input: unknown,
  context: PlanningContext,
): AcceptedSessionDecision {
  const { decision: proposal, notes } = parseSessionDecision(input);
  if (
    proposal.action !== 'dispatch' &&
    (proposal.cases.length ||
      proposal.exploreTargets.length ||
      (proposal.signedOutExploreTargets?.length ?? 0) > 0)
  )
    throw new DomainError('VALIDATION_ERROR');
  if (proposal.action === 'ask' && !proposal.question?.trim())
    throw new DomainError('VALIDATION_ERROR');
  const coverageGaps = [...notes];
  if (proposal.action !== 'dispatch' && proposal.retryCaseIds?.length)
    coverageGaps.push('用例重跑只允许 action=dispatch，已忽略本次重跑请求。');
  const seen = new Set(
    context.existingCases.map((c) =>
      sessionCaseFingerprint(c, context.targetUrl),
    ),
  );
  const seenTitles = new Set(
    context.existingCases.map((c) => entryTitleKey(c, context.targetUrl)),
  );
  const cases: PlannedSessionCase[] = [];
  const canonical = (id: string) =>
    context.retestFindingAliases?.[id.toLowerCase()] ?? id.toLowerCase();
  const claimed = new Set((context.claimedRetests ?? []).map(canonical));
  const pendingRetestIds = new Set<string>();
  const claimedEntryChecks = new Set<string>();
  for (const candidate of proposal.cases) {
    const entryUrl = displayUrl(
      validateTarget(
        candidate.entryUrl,
        context.allowedOrigins,
        context.protectedOrigins,
      ).toString(),
    );
    const knownRejection = knownFactRejection(
      candidate,
      knownPageFor(entryUrl, context.knownPageFacts),
      claimedEntryChecks,
      context.sources,
      context.existingCases,
      context.knownPageFacts ?? [],
    );
    if (knownRejection) {
      coverageGaps.push(
        `基于平台最近观察未安排「${candidate.title.slice(0, 80)}」：${knownRejection}`,
      );
      continue;
    }
    const outlineReview = reviewCaseOutline(
      candidate.outline,
      context.maxActionsPerCase,
    );
    if ('issue' in outlineReview) {
      const title =
        candidate.title.length > 80
          ? `${candidate.title.slice(0, 80)}…`
          : candidate.title;
      coverageGaps.push(`用例未派发「${title}」：${outlineReview.issue}。`);
      continue;
    }
    const ids = new Set<string>();
    // Acceptance criteria are the session agent's to write, as in Mo. A
    // citation that does not check out marks the criterion as inferred
    // instead of rejecting the plan; the executing agent judges each one.
    const criteria = candidate.criteria.map((item, index): Criterion => {
      const { sourceQuote, locator, expectedValue, ...base } = item;
      const id = ids.has(item.id)
        ? `${item.id.slice(0, 58)}_${index + 1}`
        : item.id;
      ids.add(id);
      const source = context.sources.find(
        (s) => s.ref === item.sourceRef && s.kind === item.sourceKind,
      );
      const cited =
        !!source &&
        item.sourceKind !== 'saved_case' &&
        item.sourceKind !== 'generic_smoke' &&
        (item.sourceKind === 'inferred' ||
          (!!sourceQuote.trim() && source.text.includes(sourceQuote)));
      const usable = (() => {
        try {
          return parseContract('Criterion', {
            ...base,
            id,
            ...(locator
              ? {
                  locator: {
                    by: locator.by,
                    value: locator.value,
                    ...(locator.name !== null ? { name: locator.name } : {}),
                  },
                }
              : {}),
            ...(expectedValue !== null ? { expectedValue } : {}),
            ...(cited
              ? {}
              : { sourceKind: 'inferred', sourceRef: 'session:planner' }),
          });
        } catch {
          return null;
        }
      })();
      // A structured check the planner left incomplete stays a plain
      // observable expectation for the agent to judge.
      return (
        usable ??
        parseContract('Criterion', {
          id,
          kind: 'semantic',
          description: base.description,
          sourceKind: cited ? base.sourceKind : 'inferred',
          sourceRef: cited ? base.sourceRef : 'session:planner',
        })
      );
    });
    const c = {
      ...parseContract('CandidateCase', {
        title: candidate.title,
        summary: candidate.summary,
        preconditions: candidate.preconditions,
        outline: outlineReview.outline,
        criteria,
        ...(candidate.requiresLogin !== undefined
          ? { requiresLogin: candidate.requiresLogin }
          : {}),
      }),
      entryUrl,
    };
    // Resolve and check explicit relationships *before* the proposal can
    // claim a Finding, a title/fingerprint, or a case slot. In particular, a
    // second candidate for the same held Finding must not become an ordinary
    // unlinked case just because another proposal mentioned that Finding.
    const retestOf = candidate.retestOf
      ? canonical(candidate.retestOf)
      : undefined;
    const target = retestOf
      ? context.retestFindings?.find(
          (t) => canonical(t.finding.id) === retestOf,
        )
      : undefined;
    const alreadyClaimed = !!retestOf && claimed.has(retestOf);
    const unavailable = retestOf && !target && !alreadyClaimed;
    if (unavailable)
      coverageGaps.push(
        `用例未派发「${candidate.title}」：显式复测关联（${retestOf}）不在待复测列表。`,
      );
    const holdIds = [
      ...new Set(
        retestOf
          ? [retestOf]
          : (context.dedicatedRetestFindingIds ?? []).map(canonical),
      ),
    ].filter((id) => context.retestWriteHolds?.[id]);
    if (holdIds.length) {
      const unknowns = holdIds.flatMap((id) => {
        const unknown = context.retestWriteHolds?.[id]?.unknown;
        return unknown ? [{ id, unknown }] : [];
      });
      for (const { id, unknown } of unknowns)
        coverageGaps.push(
          `用例未派发「${candidate.title}」：${target ? '复测缺陷' : '显式或点名复测来源'}（${id}），${writeReconciliationNote(unknown)}`,
        );
      if (!unknowns.length && !alreadyClaimed && !unavailable)
        for (const id of holdIds) pendingRetestIds.add(id);
      continue;
    }
    if (alreadyClaimed) {
      coverageGaps.push(`重复复测已跳过（${retestOf}）：已经有复测用例。`);
      continue;
    }
    if (unavailable) continue;
    const fingerprint = sessionCaseFingerprint(c, context.targetUrl);
    const titleKey = entryTitleKey(c, context.targetUrl);
    if (seen.has(fingerprint) || seenTitles.has(titleKey)) {
      coverageGaps.push(
        `重复用例已跳过（${seen.has(fingerprint) ? '精确指纹' : '同一入口及规范化标题'}）：${candidate.title}`,
      );
      continue;
    }
    if (cases.length >= context.remainingCases) {
      coverageGaps.push(`用例预算不足，未执行：${candidate.title}`);
      continue;
    }
    seen.add(fingerprint);
    seenTitles.add(titleKey);
    if (retestOf && target) {
      claimed.add(retestOf);
      cases.push({ ...c, retestOf });
    } else cases.push(c);
  }
  const explored = new Set(context.exploredUrls.map(displayUrl));
  const signedOutExplored = new Set(
    (context.signedOutExploredUrls ?? []).map(displayUrl),
  );
  const attachedObservations = new Set(
    (context.attachedObservationUrls ?? []).map(displayUrl),
  );
  const pendingSignedIn = new Set(
    (context.pendingExploreTargets ?? [])
      .filter((target) => !target.signedOut)
      .map((target) => displayUrl(target.url)),
  );
  const pendingSignedOut = new Set(
    (context.pendingExploreTargets ?? [])
      .filter((target) => target.signedOut)
      .map((target) => displayUrl(target.url)),
  );
  const noteUrl = (url: string) =>
    url.length > 300 ? `${url.slice(0, 300)}…` : url;
  const stopLossKey = (url: string, signedOut: boolean) =>
    `${signedOut ? 'out' : 'in'}:${url}`;
  const stopLoss = new Map(
    (context.exploreStopLoss ?? []).map((target) => [
      stopLossKey(target.url, target.signedOut),
      target,
    ]),
  );
  const stopLossRefused = new Map<string, ExploreStopLoss>();
  /** True (with a note) when the target is stopped for this session. */
  const stopped = (url: string, signedOut: boolean) => {
    const key = stopLossKey(url, signedOut);
    const target = stopLoss.get(key);
    if (!target) return false;
    coverageGaps.push(exploreStopLossNote(target));
    stopLossRefused.set(key, target);
    return true;
  };
  const exploreTargets: string[] = [];
  for (const target of proposal.exploreTargets) {
    const url = displayUrl(
      validateTarget(
        target,
        context.allowedOrigins,
        context.protectedOrigins,
      ).toString(),
    );
    if (exploreTargets.includes(url)) {
      coverageGaps.push(`本轮重复提出探索，已合并：${noteUrl(url)}`);
      continue;
    }
    if (pendingSignedIn.has(url)) {
      coverageGaps.push(
        `探索任务仍在进行，尚未取得有效观察，本轮不重复派发：${noteUrl(url)}`,
      );
      continue;
    }
    if (explored.has(url)) {
      coverageGaps.push(
        attachedObservations.has(url)
          ? `之前已探索：${noteUrl(url)}（当前规划上下文投影含同地址观察；请勿重复探索，若目标在导航菜单/子视图下请用该地址作 entryUrl 写点击进入的 cases）`
          : `之前探索过，但本轮规划上下文投影未附观察：${noteUrl(url)}（不能据历史判定；已跳过重复派发，需注明覆盖缺口）`,
      );
      continue;
    }
    if (stopped(url, false)) continue;
    if (exploreTargets.length >= context.remainingPages) {
      coverageGaps.push(`页面预算不足，未探索：${url}`);
      continue;
    }
    exploreTargets.push(url);
  }
  // A page explored without signing in is a different observation, so it is
  // deduped against its own list — asking for /login signed in afterwards is
  // still allowed (and vice versa), and so is asking for both in one round:
  // signed in, /login usually redirects into the app, so only the signed-out
  // run sees the login form itself. The two jobs have different keys.
  const signedOutExploreTargets: string[] = [];
  for (const target of proposal.signedOutExploreTargets ?? []) {
    const url = displayUrl(
      validateTarget(
        target,
        context.allowedOrigins,
        context.protectedOrigins,
      ).toString(),
    );
    if (signedOutExploreTargets.includes(url)) {
      coverageGaps.push(`本轮重复提出未登录探索，已合并：${noteUrl(url)}`);
      continue;
    }
    if (pendingSignedOut.has(url)) {
      coverageGaps.push(
        `未登录探索任务仍在进行，尚未取得有效观察，本轮不重复派发：${noteUrl(url)}`,
      );
      continue;
    }
    if (signedOutExplored.has(url)) {
      coverageGaps.push(
        attachedObservations.has(url)
          ? `之前未登录探索过：${noteUrl(url)}（当前规划上下文投影含同地址观察；请勿重复派发未登录探索，可直接用该地址作 entryUrl 写 requiresLogin=false 的 cases）`
          : `之前未登录探索过，但本轮规划上下文投影未附观察：${noteUrl(url)}（不能据历史判定；已跳过重复派发，需注明覆盖缺口）`,
      );
      continue;
    }
    if (stopped(url, true)) continue;
    if (
      exploreTargets.length + signedOutExploreTargets.length >=
      context.remainingPages
    ) {
      coverageGaps.push(`页面预算不足，未探索：${url}`);
      continue;
    }
    signedOutExploreTargets.push(url);
  }
  return {
    action: proposal.action,
    rationale: proposal.rationale,
    cases,
    exploreTargets,
    signedOutExploreTargets,
    coverageGaps: [
      ...new Set([...proposal.coverageGaps, ...coverageGaps]),
    ].slice(0, 100),
    plannerGaps: [...new Set(proposal.coverageGaps)].slice(0, 100),
    platformNotes: [...new Set(coverageGaps)].slice(0, 100),
    duplicateFindings: proposal.duplicateFindings ?? [],
    assumptions: proposal.assumptions ?? [],
    ...(pendingRetestIds.size
      ? { pendingRetestIds: [...pendingRetestIds] }
      : {}),
    ...(stopLossRefused.size
      ? { stopLossRefused: [...stopLossRefused.values()] }
      : {}),
    retryCaseIds:
      proposal.action === 'dispatch' ? (proposal.retryCaseIds ?? []) : [],
    ...(typeof proposal.title === 'string' && proposal.title.trim()
      ? { title: proposal.title.trim() }
      : {}),
  };
}
