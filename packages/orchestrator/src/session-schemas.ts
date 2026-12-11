import { createHash } from 'node:crypto';
import {
  getValidator,
  type BrowserSnapshot,
  type ContractName,
  type Finding,
  type SnapshotNode,
} from '@localqa/contracts';
import type { BusinessWriteKind } from '@localqa/storage';
import { redactText } from '@localqa/model-gateway';
import { safeWriteText } from './decision-note.js';
import {
  INVALID_PLAN_STREAK_LIMIT,
  WRITE_HELD_SESSION_SUMMARY,
  writeUncertainVerdict,
  type SessionContext,
} from './session-agent.js';
import { CASE_RETRY_LIMIT } from './session-retries.js';
import {
  EXPLORE_STOP_LOSS_NOTE_PREFIX,
  sessionEntryUrl,
} from './session-planning.js';
import { projectRetests, retestAssertions } from './session-retests.js';
import { writeReconciliationNote, type CaseWriteHold } from './write-safety.js';

/** Only reachable contract definitions, so planning does not send the entire API schema. */
export function sessionOutputSchema(
  name: 'SessionDecision' | 'SessionConclusion',
): Record<string, unknown> {
  const definition = (key: string) => getValidator(key as ContractName).schema;
  const selected: Record<string, unknown> = {};
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (
        key === '$ref' &&
        typeof child === 'string' &&
        child.startsWith('#/$defs/')
      ) {
        const dependency = child.slice('#/$defs/'.length);
        if (!(dependency in selected)) {
          selected[dependency] = definition(dependency);
          visit(selected[dependency]);
        }
      } else visit(child);
    }
  };
  visit(definition(name));
  return { ...(definition(name) as Record<string, unknown>), $defs: selected };
}

/** Text that reports an outcome: kept ahead of ordinary page copy. */
const FEEDBACK_ROLES = new Set([
  'alert',
  'status',
  'log',
  'alertdialog',
  'dialog',
]);

/** Controls a case can act on; the planner must see these first. */
const ACTIONABLE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'password',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'menuitem',
  'tab',
  'spinbutton',
  'slider',
  'textarea',
  'select',
]);

/**
 * The nodes of a page worth planning against, in page order: controls first,
 * then nodes with visible text; wrappers with no text are dropped. Only the
 * first nodes in page order used to be kept, so a page whose header and
 * layout came first hid every button from the planner.
 */
export function planningNodes<
  T extends {
    role: string;
    name: string;
    text: string;
    inputType?: string;
    relatedNodeId?: string;
    invalid?: boolean;
  },
>(nodes: readonly T[], limit: number): T[] {
  // 0 controls (an <input> may carry its type as role); 1 feedback a case
  // checks (alerts, status, field messages); 2 other visible text; 3 empty
  // wrappers, dropped (a test id or synthetic name is not text).
  const rank = (node: T) =>
    ACTIONABLE_ROLES.has(node.role) || node.inputType !== undefined
      ? 0
      : !node.text.trim()
        ? 3
        : FEEDBACK_ROLES.has(node.role) || node.relatedNodeId || node.invalid
          ? 1
          : 2;
  const keep = new Set(
    nodes
      .map((node, index) => ({ node, index, rank: rank(node) }))
      .filter((entry) => entry.rank < 3)
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .slice(0, limit)
      .map((entry) => entry.index),
  );
  return nodes.filter((_, index) => keep.has(index));
}

const DISPATCH_REFUSAL_PREFIXES = [
  '用例未派发',
  '重复用例已跳过',
  '用例预算不足',
  '用例重跑已忽略',
  '用例重跑第 ',
  'retryCaseIds ',
  'signedOutExploreTargets ',
  '本轮重复提出探索',
  '探索任务仍在进行',
  '之前已探索',
  '之前探索过',
  '页面预算不足',
  '本轮重复提出未登录探索',
  '未登录探索任务仍在进行',
  '之前未登录探索过',
  EXPLORE_STOP_LOSS_NOTE_PREFIX,
];

// v5 stored free-text refusal labels in gaps. Do not forward those legacy
// strings to another model (or add them to a new public event).
export const EXPLORE_WRITE_NOTE_PREFIX = 'BUSINESS_WRITE_REQUIRES_CASE：';
export const EXPLORE_WRITE_REFUSAL_LIMIT = 3;
export const EXPLORE_WRITE_STOP_NOTE =
  '因页面没有业务进展且反复请求写操作，已结束本次探索。';
const WRITE_KINDS: readonly BusinessWriteKind[] = [
  'submit',
  'save',
  'create',
  'delete',
  'confirm',
  'send',
  'update',
];
const WRITE_CONTROL_TYPES = [
  'button',
  'link',
  'menuitem',
  'submit',
  'image',
  'other',
] as const;
const SNAPSHOT_UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

type WriteControlType = (typeof WRITE_CONTROL_TYPES)[number];

// The original snapshot ordinal is stable within that snapshot. The key
// is for Planner display only, paired with observationRef, never a DOM ID.
export const explorerWriteControlRef = (controlIndex: number): string =>
  `control:${controlIndex}`;

export interface ExplorerWriteRefusal {
  kind: BusinessWriteKind;
  controlType: WriteControlType;
  snapshotId: string;
  pageRef: string;
  frameIndex: number;
  controlIndex: number;
}

/** Same browser tab may have visited two different pages. Salt the opaque
 * location reference with the browser page ID; do not include href, frame
 * names, test IDs or field/label text in the handoff. */
export function explorerWritePageRef(
  snapshot: Pick<BrowserSnapshot, 'pageId' | 'displayUrl'>,
): string {
  return `page:${createHash('sha256')
    .update(JSON.stringify([snapshot.pageId, snapshot.displayUrl]))
    .digest('hex')
    .slice(0, 24)}`;
}

export function isLegacyExploreWriteNote(value: string): boolean {
  return value.startsWith(EXPLORE_WRITE_NOTE_PREFIX);
}

/** Rebuild, rather than copying, the fixed wire/storage shape. */
export function readExplorerWriteRefusal(
  value: unknown,
): ExplorerWriteRefusal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { kind, controlType, snapshotId, pageRef, frameIndex, controlIndex } =
    value as Partial<ExplorerWriteRefusal>;
  if (
    !kind ||
    !WRITE_KINDS.includes(kind) ||
    !controlType ||
    !WRITE_CONTROL_TYPES.includes(controlType) ||
    typeof snapshotId !== 'string' ||
    !SNAPSHOT_UUID.test(snapshotId) ||
    typeof pageRef !== 'string' ||
    !/^page:[\da-f]{24}$/.test(pageRef) ||
    typeof frameIndex !== 'number' ||
    !Number.isSafeInteger(frameIndex) ||
    frameIndex < 0 ||
    frameIndex >= 100 ||
    typeof controlIndex !== 'number' ||
    !Number.isSafeInteger(controlIndex) ||
    controlIndex < 1 ||
    controlIndex > 1000
  )
    return null;
  return { kind, controlType, snapshotId, pageRef, frameIndex, controlIndex };
}

export function explorerWriteRefusalKey(ref: ExplorerWriteRefusal): string {
  return JSON.stringify([
    ref.snapshotId,
    ref.pageRef,
    ref.frameIndex,
    ref.controlIndex,
    ref.kind,
    ref.controlType,
  ]);
}

export function makeExplorerWriteRefusal(
  snapshot: BrowserSnapshot,
  node: SnapshotNode,
  kind: BusinessWriteKind,
): ExplorerWriteRefusal | null {
  if (
    snapshot.redacted !== true ||
    !Array.isArray(snapshot.frameIds) ||
    !Array.isArray(snapshot.nodes)
  )
    return null;
  if (
    snapshot.nodes.filter(
      (candidate) =>
        candidate.frameId === node.frameId && candidate.nodeId === node.nodeId,
    ).length !== 1
  )
    return null;
  const controlType =
    [node.inputType, node.role].find((value) =>
      WRITE_CONTROL_TYPES.includes(value as WriteControlType),
    ) ?? 'other';
  return readExplorerWriteRefusal({
    kind,
    controlType,
    snapshotId: snapshot.snapshotId,
    pageRef: explorerWritePageRef(snapshot),
    frameIndex: snapshot.frameIds.indexOf(node.frameId),
    controlIndex: snapshot.nodes.indexOf(node) + 1,
  });
}

export function readExplorerWriteRefusals(
  value: unknown,
): ExplorerWriteRefusal[] {
  if (!Array.isArray(value)) return [];
  const distinct = new Map<string, ExplorerWriteRefusal>();
  for (const item of value.slice(-EXPLORE_WRITE_REFUSAL_LIMIT)) {
    const ref = readExplorerWriteRefusal(item);
    if (ref) distinct.set(explorerWriteRefusalKey(ref), ref);
  }
  return [...distinct.values()];
}

/** Keep the recent persisted refusal notes even if ordinary gaps crowd the tail. */
function recentDispatchNotes(gaps: readonly string[]): string[] {
  return gaps
    .filter((gap) =>
      DISPATCH_REFUSAL_PREFIXES.some((prefix) => gap.startsWith(prefix)),
    )
    .slice(-6)
    .map((gap) => redactText(gap).slice(0, 200));
}

/** Safe account of the previous rejection: schema paths or bounded dispatch notes. */
function rejectedPlanNotice(
  context: SessionContext,
): Record<string, unknown> | null {
  const streak = context.session.invalidPlanStreak ?? 0;
  const failure = context.session.lastPlanFailure ?? null;
  if (streak <= 0 || !failure) return null;
  if (failure.reasonCode === 'EMPTY_DISPATCH') {
    const dispatchNotes = recentDispatchNotes(context.session.coverageGaps);
    const where = dispatchNotes.length
      ? '，可参考 previousPlanRejected.dispatchNotes 中近期的拒绝提示'
      : '';
    return {
      attempt: streak,
      limit: INVALID_PLAN_STREAK_LIMIT,
      reasonCode: failure.reasonCode,
      schemaErrors: [],
      dispatchNotes,
      instruction: `上一轮 action=dispatch，但 cases、exploreTargets、signedOutExploreTargets 和 retryCaseIds 都为零（或全部被平台按范围、步数、重复、重跑条件或名额规则去掉${where}），没有派出任何任务。严禁在 exploreTargets / signedOutExploreTargets 中重复派发已在 sessionState.exploredUrls / signedOutExploredUrls 里的地址！上一轮 rationale 里打算补测的内容如果还需要测：若目标功能位于已探索入口下的导航菜单、Tab 或 SPA 子视图中，请以该已知根/入口地址作为 cases[].entryUrl，直接写成「点击对应导航菜单/链接进入目标模块并验证」的 cases；若 observations 的节点中已有尚未探索的新同源链接 href，可派发该新 href 到 exploreTargets 或直接作为 cases[].entryUrl 写成 cases；确实不再需要测试时用 action=finish。再次空派工将直接收尾。`,
    };
  }
  const reason = failure.providerStatus
    ? `上一轮规划请求被模型服务拒绝（HTTP ${failure.providerStatus}），没有得到输出，不是你的输出有误。`
    : failure.reasonCode === 'MODEL_OUTPUT_TRUNCATED'
      ? '上一轮结构化输出被截断，没有通过格式校验。'
      : failure.reasonCode === 'TARGET_NOT_ALLOWED'
        ? '上一轮方案引用了未授权地址，没有通过服务端校验。'
        : '上一轮输出未通过格式校验（缺少必填字段、字段类型不符，或包含 schema 未定义的字段）。';
  const where = failure.schemaErrors.length
    ? `问题位置（schema 路径:关键词:属性名）：${failure.schemaErrors.join('；')}。`
    : '';
  return {
    attempt: streak,
    limit: INVALID_PLAN_STREAK_LIMIT,
    reasonCode: failure.reasonCode,
    schemaErrors: failure.schemaErrors,
    instruction: `${reason}${where}请严格按 outputSchema 输出 SessionDecision：只输出 JSON，不要包含 schema 未定义的字段（例如 cases[] 里不要出现 id、report、retryCount），必填字段必须齐全。不要用 action=ask 向用户索要上一轮的输出原文或询问格式问题——用户看不到也无法回答，会话会因此挂起；直接重新输出一份合规的 SessionDecision。这是连续第 ${streak} 次不合格，达到 ${INVALID_PLAN_STREAK_LIMIT} 次将停止规划并收尾。`,
  };
}

function writeHoldContext(hold: CaseWriteHold) {
  return {
    ...(hold.unknown
      ? {
          unknown: {
            ...hold.unknown,
            note: writeReconciliationNote(hold.unknown),
          },
        }
      : {}),
    ...(hold.pending ? { pending: hold.pending } : {}),
  };
}

/** Keep identities, latest results, retry fences and finding review fields even
 * when long narrative context is trimmed. Summaries retain only unique findings. */
export function sessionModelContext(
  context: SessionContext,
  purpose: 'plan' | 'summarize' = 'plan',
): Record<string, unknown> {
  // The brief is both a user source and a sessionState field. Scrub both
  // representations, before clipping, so one cannot undo the other.
  const brief = safeWriteText(context.session.objective, 1800);
  const findings = context.findings.filter(
    (finding) =>
      purpose !== 'summarize' || finding.triageDisposition !== 'duplicate',
  );
  // Keep actual verdicts in storage. Unsettled writes or a timed-out first
  // retest cannot present their pass/issue evidence as a current assertion.
  const assertions = retestAssertions(
    context.session.retests ?? [],
    context.cases,
    context,
  );
  const effectiveHold = (caseId: string) =>
    assertions.get(caseId)?.hold ?? context.caseWriteHolds?.[caseId];
  const cases = context.cases.map((c): SessionContext['cases'][number] => {
    const caseId = c.definition.id;
    if (!effectiveHold(caseId) && !assertions.get(caseId)?.frozen) return c;
    if (c.outcome === 'passed' || c.outcome === 'issue_found')
      return { ...c, outcome: 'inconclusive', verdict: null };
    return c.verdict && !writeUncertainVerdict(c)
      ? {
          ...c,
          verdict: {
            ...c.verdict,
            summary: '',
            criterionResults: [],
            verified: [],
          },
        }
      : c;
  });
  const uncertainCases = new Set(
    context.cases
      .filter(
        (c) =>
          effectiveHold(c.definition.id) ||
          assertions.get(c.definition.id)?.frozen ||
          writeUncertainVerdict(c),
      )
      .map((c) => c.definition.id),
  );
  const currentEvidence = new Set(
    cases
      .filter((c) => c.outcome === 'issue_found')
      .map((c) => c.definition.id),
  );
  const currentRetests = context.session.retests
    ? projectRetests(
        context.session,
        context.cases,
        context.findings,
        context,
      ).map(({ verdictId: _verdictId, ...retest }) => retest)
    : undefined;
  const linked = new Set(
    context.cases.flatMap(({ definition }) =>
      definition.retestOf
        ? [
            context.retestFindingAliases?.[definition.retestOf] ??
              definition.retestOf,
          ]
        : [],
    ),
  );
  const heldOverview =
    uncertainCases.size ||
    (context.requestedRetestFindingIds ?? []).some(
      (id) => !linked.has(id) && context.retestWriteHolds?.[id],
    );
  const overview = heldOverview
    ? WRITE_HELD_SESSION_SUMMARY
    : context.session.summary;
  const caseContext = (c: SessionContext['cases'][number], compact = 0) => {
    const navigation = c.definition.outline[0]?.startsWith('Navigate ');
    const outline = navigation
      ? c.definition.outline.slice(1)
      : c.definition.outline;
    const criteria = c.definition.criteria.slice(0, compact ? 3 : 20);
    const retry = context.caseRetries?.[c.definition.id];
    const hold = effectiveHold(c.definition.id);
    const decisionHold = context.caseDecisionWriteHolds?.[c.definition.id];
    const retryHold =
      purpose === 'plan' &&
      decisionHold &&
      ((decisionHold.unknown && !hold?.unknown) ||
        (decisionHold.pending && !hold?.pending))
        ? decisionHold
        : undefined;
    const retestOf = c.definition.retestOf;
    const sourceHold = retestOf
      ? context.retestSourceWriteHolds?.[retestOf.toLowerCase()]
      : undefined;
    const verdict = c.verdict;
    const results = !compact
      ? verdict?.criterionResults
      : purpose === 'plan' &&
          (verdict?.status === 'blocked' || verdict?.status === 'inconclusive')
        ? criteria.flatMap(({ id }) => {
            const judged = verdict.criterionResults.find(
              (item) => item.criterionId === id,
            );
            return judged ? [{ criterionId: id, result: judged.result }] : [];
          })
        : undefined;
    return {
      caseId: c.definition.id,
      entryUrl: sessionEntryUrl(c.definition, context.targetUrl),
      requiresLogin: c.definition.requiresLogin !== false,
      title: c.definition.title.slice(
        0,
        compact === 2 ? 60 : compact ? 80 : 120,
      ),
      outcome: c.outcome,
      ...(hold ? { writeReconciliation: writeHoldContext(hold) } : {}),
      ...(retryHold
        ? { retryWriteReconciliation: writeHoldContext(retryHold) }
        : {}),
      ...(retestOf ? { retestOf } : {}),
      ...(sourceHold
        ? { retestSourceWriteReconciliation: writeHoldContext(sourceHold) }
        : {}),
      retryCount: retry?.retries ?? 0,
      lastAttempt: retry?.lastAttempt ?? (c.verdict ? 1 : 0),
      preconditions: c.definition.preconditions
        .slice(0, compact === 2 ? 1 : compact ? 2 : 4)
        .map((item) => item.slice(0, compact === 2 ? 60 : compact ? 80 : 160)),
      outline: outline
        .slice(0, compact === 2 ? 1 : compact ? 2 : 6)
        .map((step) => step.slice(0, compact === 2 ? 60 : compact ? 100 : 180)),
      criteria: criteria.map((k) => ({
        id: k.id,
        description: k.description.slice(
          0,
          compact === 2 ? 40 : compact ? 80 : 180,
        ),
        ...(!compact
          ? { sourceKind: k.sourceKind, sourceRef: k.sourceRef }
          : {}),
      })),
      ...(criteria.length < c.definition.criteria.length
        ? { criteriaOmitted: c.definition.criteria.length - criteria.length }
        : {}),
      ...(!compact || results !== undefined ? { results } : {}),
      report: c.verdict
        ? {
            status: c.verdict.status,
            reasonCode: c.verdict.reasonCode,
            summary: c.verdict.summary.slice(
              0,
              compact === 2 ? 120 : compact ? 200 : 400,
            ),
            verified: (c.verdict.verified ?? [])
              .slice(0, compact === 2 ? 0 : compact ? 2 : 6)
              .map((item) => item.slice(0, compact ? 100 : 160)),
            gaps: c.verdict.gaps
              .slice(0, compact === 2 ? 2 : compact ? 3 : 6)
              .map((gap) =>
                gap.slice(0, compact === 2 ? 80 : compact ? 100 : 200),
              ),
          }
        : null,
    };
  };
  const findingContext = (
    f: SessionContext['findings'][number],
    compact = 0,
  ) => {
    const historical =
      f.caseIds.some((id) => uncertainCases.has(id)) &&
      !f.caseIds.some((id) => currentEvidence.has(id));
    return {
      id: f.id,
      title: f.title.slice(0, compact === 2 ? 60 : compact ? 80 : 120),
      status: historical ? 'unconfirmed' : f.status,
      ...(historical ? { historicalWriteEvidence: true } : {}),
      triageDisposition: f.triageDisposition,
      duplicateOf: f.duplicateOf ?? null,
      ...(f.knownFindingId ? { knownFindingId: f.knownFindingId } : {}),
      ...(f.recurrenceOf && !historical
        ? { recurrenceOf: f.recurrenceOf }
        : {}),
      caseIds: f.caseIds,
      expected: f.expected.slice(0, compact === 2 ? 64 : compact ? 80 : 200),
      actual: f.actual.slice(0, compact === 2 ? 64 : compact ? 80 : 200),
    };
  };
  const rejectedPlan = purpose === 'plan' ? rejectedPlanNotice(context) : null;
  // Earlier runs' problems, only for planning (linking happens there).
  const knownFinding = (f: Finding, compact = false) => ({
    id: f.id,
    title: f.title.slice(0, compact ? 60 : 100),
    severity: f.severity,
    status: f.status,
    triageDisposition: f.triageDisposition,
    ...(compact
      ? {}
      : { expected: f.expected.slice(0, 100), actual: f.actual.slice(0, 120) }),
  });
  const known = purpose === 'plan' ? (context.knownFindings ?? []) : [];
  // Problems marked fixed since an earlier run, to re-check (cases[].retestOf).
  const retest = purpose === 'plan' ? (context.retestFindings ?? []) : [];
  const requestedRetestWriteHolds = (
    context.requestedRetestFindingIds ?? []
  ).flatMap((findingId) => {
    const hold = context.retestWriteHolds?.[findingId];
    return hold &&
      (purpose === 'plan' || !linked.has(findingId)) &&
      !retest.some((target) => target.finding.id === findingId)
      ? [{ findingId, writeReconciliation: writeHoldContext(hold) }]
      : [];
  });
  const retestFinding = (t: (typeof retest)[number], compact = false) => {
    const hold = context.retestWriteHolds?.[t.finding.id];
    return {
      id: t.finding.id,
      title: t.finding.title.slice(0, compact ? 60 : 120),
      severity: t.finding.severity,
      fixedBy: t.requested
        ? 'not_yet'
        : t.finding.triageDisposition === 'closed'
          ? 'review'
          : 'zentao',
      entryUrl: t.entryUrl,
      requiresLogin: t.requiresLogin,
      ...(t.requested ? { requested: true } : {}),
      ...(hold ? { writeReconciliation: writeHoldContext(hold) } : {}),
      reproSteps: t.finding.reproSteps
        .slice(0, compact ? 3 : 6)
        .map((step) => step.slice(0, compact ? 80 : 160)),
      expected: t.finding.expected.slice(0, compact ? 80 : 200),
      ...(compact ? {} : { actual: t.finding.actual.slice(0, 160) }),
    };
  };
  // SessionAgent has already scrubbed the text before it became part of a
  // source. Compact both surfaces without splitting a Unicode code point.
  const clip = (text: string, max: number) =>
    text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, '');
  const sourcesFor = (count: number, max?: number) =>
    context.sources.slice(0, count).map((source) => ({
      ...source,
      text: clip(
        source.text,
        max ?? (source.kind === 'user_spec' ? 2400 : 1000),
      ),
    }));
  const observationsFor = (nodes: number, pages: number) =>
    context.observations.slice(0, pages).map((observation) => ({
      ...observation,
      nodes: planningNodes(observation.nodes, nodes).map((node) => ({
        ...node,
        text: clip(node.text, 100),
      })),
    }));
  const coverageGaps = context.session.coverageGaps
    .filter((gap) => !isLegacyExploreWriteNote(gap))
    .slice(-10);
  // A repeated gap ends with its count ("…（×3）"); clipping keeps the count.
  const clipGap = (gap: string) => {
    const mark = /（×\d+）$/u.exec(gap)?.[0] ?? '';
    return mark && Array.from(gap).length > 200
      ? `${safeWriteText(gap.slice(0, -mark.length), 200 - mark.length)}${mark}`
      : safeWriteText(gap, 200);
  };
  // A separate small lane, deliberately left intact by all compaction
  // branches. Never use caller/model free text as a substitute for this ref.
  const writeRefusals =
    purpose === 'plan'
      ? readExplorerWriteRefusals(context.explorerWriteRefusals).map(
          ({ snapshotId, ...ref }) => ({
            ...ref,
            observationRef: `observation:${snapshotId}`,
            controlRef: explorerWriteControlRef(ref.controlIndex),
            controlAvailable: false,
          }),
        )
      : [];
  const result: Record<string, unknown> = {
    // Named sessionState, not session: the model gateway redacts any member
    // called "session" (a session cookie), which blanked the whole state.
    sessionState: {
      ...context.session,
      reviewedTaskIds: undefined,
      // The exact wait ledger is scheduler-owned, not a model decision.
      writeWait: undefined,
      ...(currentRetests ? { retests: currentRetests } : {}),
      objective: brief,
      plan: context.session.plan.slice(0, 500),
      history: context.session.history.slice(-12).map((round) => ({
        ...round,
        reason: round.reason.slice(0, 200),
      })),
      coverageGaps: coverageGaps.map(clipGap),
      plannerGaps: context.session.plannerGaps?.map((gap) => gap.slice(0, 200)),
      summary: overview.slice(0, 1000),
    },
    actionPolicy: context.actionPolicy,
    taskIntent: context.taskIntent,
    writeScope: context.writeScope,
    assertionCapabilities: context.assertionCapabilities,
    signIn: context.signIn,
    ...(context.signIn?.breakerOpen
      ? {
          signInGuidance:
            'signIn.breakerOpen=true 表示该认证配置已熔断：任何主题均不得 action=ask 或派发依赖该登录的任务；平台会将熔断原因写入 coverageGaps，继续无须登录的工作或收尾。',
        }
      : (context.signIn?.blockedNonCredential ?? 0) > 0
        ? {
            signInGuidance:
              'signIn.blockedNonCredential 是本会话因账号以外的原因（例如执行浏览器不可用、认证配置已被平台暂停使用、登录页不可达）没能完成登录的任务数，lastNonCredentialFailure 是最近一次的原因码和说明。这不是账号被拒：signIn.failed 的含义不变，不能据此用 action=ask 询问账号；也不要为此反复派发同一探索或重跑同一用例，把原因写进 coverageGaps，继续其他可测项或 action=finish。',
          }
        : {}),
    ...(purpose === 'plan' && context.exploreStopLoss?.length
      ? {
          exploreStopLoss: context.exploreStopLoss,
          exploreStopLossGuidance:
            '平台已停止派发这些探索目标：同一地址（登录与未登录分开计）连续多次以相同原因（reasonCode）失败且没有取得任何页面。不要再把它们放进 exploreTargets / signedOutExploreTargets（会被拒绝）；有其他可测入口就改派，否则 action=finish，并在 coverageGaps 写明目标、原因和次数。',
        }
      : {}),
    remainingCases: context.remainingCases,
    remainingPages: context.remainingPages,
    ...(context.maxActionsPerCase !== undefined
      ? { maxActionsPerCase: context.maxActionsPerCase }
      : {}),
    concurrency: context.concurrency,
    caseRetryLimit: CASE_RETRY_LIMIT,
    findingCount: findings.filter((f) => f.triageDisposition !== 'duplicate')
      .length,
    ...(rejectedPlan ? { previousPlanRejected: rejectedPlan } : {}),
    activeTasks: context.activeTasks,
    sources: sourcesFor(8),
    observations: observationsFor(40, 4),
    ...(purpose === 'plan' && context.knownPageFacts?.length
      ? { knownPageFacts: context.knownPageFacts }
      : {}),
    ...(writeRefusals.length
      ? {
          explorerWriteRefusals: writeRefusals,
          explorerWriteRefusalGuidance:
            '探索任务报告了这些业务写操作被拒绝；引用不是操作权限或执行结果。如需测试先规划具体用例。pageRef 只标识页面；仅在 controlAvailable=true 时，可用 observationRef 找到同一快照下 nodeId 等于 controlRef 的节点。帧/控件序号是原快照序号，不是当前列表下标。否则本轮未附该控件，不从其他快照、文本片段或引用猜测控件或地址。',
        }
      : {}),
    cases: cases.map((c) => caseContext(c)),
    findings: findings.map((f) => findingContext(f)),
    ...(known.length
      ? { knownFindings: known.map((f) => knownFinding(f)) }
      : {}),
    ...(retest.length
      ? { retestFindings: retest.map((t) => retestFinding(t)) }
      : {}),
    ...(requestedRetestWriteHolds.length ? { requestedRetestWriteHolds } : {}),
    ...(context.caseWriteHolds ||
    context.caseDecisionWriteHolds ||
    context.retestWriteHolds
      ? {
          writeReconciliationGuidance:
            purpose === 'plan'
              ? '仅对带 writeReconciliation、retryWriteReconciliation 或 retestSourceWriteReconciliation 的用例或缺陷：不要重跑、复现、去掉 retestOf 或换名重放原写流程；pending 等待结算，unknown 仅做只读检查或交由人工核对。其他用例不受影响。requestedRetestWriteHolds 是已点名复测缺陷的同类约束。historicalWriteEvidence 只供追溯，不是本次复现确认。'
              : '仅对标记 unknown 的用例或点名复测缺陷保留写入覆盖缺口，不把对应业务变化当作已验证；pending 仍在结算，不写入长期覆盖缺口。historicalWriteEvidence 只供追溯，不是本次复现确认。',
        }
      : {}),
    contextNote:
      '上下文包含全部用例/缺陷标识、最近执行结果、重跑次数及合并关系；长文本、部分验收描述、旧观察和旧规划轮次经过裁剪。cases[].report 仅是最近一次非复现的执行尝试；新尝试无有效报告时为 null，不得套用旧报告。activeTasks 是尚未完成的任务，不要把它们判为失败、重复派工或提前报告完成。duplicate 缺陷仅供追溯，不作为独立缺陷计数或 sameAs 目标。knownFindings 是本项目之前运行报告过的问题（只读），用于判断本运行的缺陷是不是老问题。retestFindings 是之前报告、现已标记修复（审核关闭或禅道已解决）且本运行还没复测的问题；sessionState.retests 是本运行已派出的复测及结果。',
  };
  const size = () => Buffer.byteLength(JSON.stringify(result), 'utf8');
  // Shrink page observations step by step before dropping them.
  // Fewer nodes per page before fewer pages: every observed page stays.
  if (size() > 24000) result['observations'] = observationsFor(20, 4);
  if (size() > 24000) result['observations'] = observationsFor(12, 4);
  if (size() > 24000) result['observations'] = observationsFor(8, 2);
  if (size() > 24000 && context.knownPageFacts?.length) {
    const facts = context.knownPageFacts;
    delete result['knownPageFacts'];
    result['knownPageFacts'] = facts.slice(0, 4);
  }
  if (size() > 24000 && known.length)
    result['knownFindings'] = known
      .slice(0, 15)
      .map((f) => knownFinding(f, true));
  if (size() > 24000 && retest.length)
    result['retestFindings'] = retest
      .filter(
        (t, index) => index < 10 || context.retestWriteHolds?.[t.finding.id],
      )
      .map((t) => retestFinding(t, true));
  if (size() > 24000) result['sources'] = sourcesFor(4, 500);
  if (size() > 24000) result['cases'] = cases.map((c) => caseContext(c, 1));
  if (size() > 24000)
    result['findings'] = findings.map((f) => findingContext(f, 1));
  if (size() > 24000) {
    result['sessionState'] = {
      round: context.session.round,
      status: context.session.status,
      objective: clip(brief, 500),
      summary: overview.slice(0, 500),
      ...(currentRetests
        ? {
            retests: currentRetests.map(
              ({ title: _title, ...retest }) => retest,
            ),
          }
        : {}),
      history: context.session.history.slice(-6).map((round) => ({
        round: round.round,
        reason: round.reason.slice(0, 80),
      })),
    };
    result['sources'] = sourcesFor(3, 200);
    result['activeTasks'] = context.activeTasks.map((task) => ({
      ...task,
      summary: task.summary.slice(0, 40),
    }));
  }
  if (size() > 24000) result['cases'] = cases.map((c) => caseContext(c, 2));
  if (size() > 24000)
    result['findings'] = findings.map((f) => findingContext(f, 2));
  // Resolve only against the displayed nodes left after compaction. A page
  // match alone (or a clipped source text) cannot identify the activation.
  const displayed = result['observations'] as SessionContext['observations'];
  for (const ref of writeRefusals) {
    ref.controlAvailable = displayed.some(
      (observation) =>
        observation.pageRef === ref.pageRef &&
        `observation:${observation.snapshotId}` === ref.observationRef &&
        observation.nodes.some((node) => node.nodeId === ref.controlRef),
    );
  }
  return result;
}
