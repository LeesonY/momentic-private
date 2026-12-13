import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  parseContract,
  type Run,
  type SessionReport,
  type SessionRetest,
  type BrowserSnapshot,
  type CaseRecord,
  type Finding,
} from '@localqa/contracts';
import { sanitizeText } from '@localqa/browser';
import { DomainError, displayUrl, smokeCase } from '@localqa/domain';
import { appendEvent, hashPayload, StorageError } from '@localqa/storage';
import type { Coordinator, JobRow } from './core.js';
import { AUTH_PROFILE_BREAKER_MESSAGE } from './auth-execution.js';
import {
  exploreStopLossFinishGap,
  KNOWN_PAGE_FACTS_BASE_BYTES,
  KNOWN_PAGE_FACTS_MAX,
  KNOWN_PAGE_FACTS_MAX_BYTES,
  KNOWN_PAGE_FACTS_TTL_MS,
  parseSessionDecision,
  reviewSessionProposal,
  sessionEntryUrl,
  type ExploreStopLoss,
  type PlannerPageFact,
  type SessionSource,
} from './session-planning.js';
import {
  endedOnPermissionQuestion,
  preservesPartialProgress,
  sessionTerminalReason,
} from './run-outcome.js';
import { mergeSessionFindings } from './session-findings.js';
import {
  EXPLORE_WRITE_REFUSAL_LIMIT,
  EXPLORE_WRITE_STOP_NOTE,
  explorerWriteControlRef,
  explorerWritePageRef,
  explorerWriteRefusalKey,
  isLegacyExploreWriteNote,
  makeExplorerWriteRefusal,
  planningNodes,
  readExplorerWriteRefusals,
  sessionModelContext,
  type ExplorerWriteRefusal,
} from './session-schemas.js';
import { safeWriteText } from './decision-note.js';
import {
  RETEST_LIMIT,
  closeRetests,
  conclusiveCaseRetest,
  freezeRetest,
  isPendingRetest,
  maskHeldRetest,
  refreshRetests,
  retestAssertions,
  retestRecurrenceLinks,
  type RetestTarget,
} from './session-retests.js';
import {
  readCaseRetries,
  retrySessionCases,
  type CaseRetryState,
} from './session-retries.js';
import {
  readCaseWriteHolds,
  readFindingWriteHolds,
  readFindingSourceWriteHolds,
  resolveFindingGroups,
  WRITE_HOLD_WAIT_MS,
  writeReconciliationNote,
  type CaseWriteHold,
} from './write-safety.js';

/** Each round adds at most 4 cases, so 100+ case sessions need many rounds;
 * budgets bound the cost. History keeps only the latest rounds. */
export const SESSION_ROUND_LIMIT = 1000;
export const SESSION_HISTORY_LIMIT = 64;
/**
 * A malformed/unauthorized planner round no longer ends the session: up to two
 * consecutive invalid rounds are retried. The third consecutive invalid round
 * stops planning and finalizes, so a broken provider cannot loop or bill
 * forever. Any accepted round clears the streak.
 */
export const INVALID_PLAN_STREAK_LIMIT = 3;
/**
 * An explore target (address plus signed-in/out) that failed this many times
 * in a row with the same non-transient reason and no page is not dispatched
 * again in the session (P21: a crashed shared browser or an open credential
 * breaker answered every explore with AUTH_FAILED and pages=[], and one
 * planner re-sent the same explore 16 times).
 */
export const EXPLORE_FAILURE_STOP_LIMIT = 2;
/** Provider failures and account contention: the platform retries these
 * itself (sign-in-retry.ts), and they say nothing about the target or the
 * account. They neither count toward nor reset an explore stop-loss. */
const TRANSIENT_FAILURE_CODES: ReadonlySet<string> = new Set([
  'MODEL_TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'RATE_LIMITED',
]);
/** Earlier runs' findings offered to the planner for cross-run linking. */
export const KNOWN_FINDING_LIMIT = 30;
/** Assumptions kept on the session report, newest last. */
const SESSION_ASSUMPTION_LIMIT = 30;
/** A session that ends without one executable case. */
const NO_EXECUTABLE_CASE_GAP =
  '本次没有可执行用例，不能据此认为目标系统通过测试。';
/** An explorer's refused business write, said once per session. */
const EXPLORE_WRITE_SKIPPED_NOTE =
  '探索的业务写操作未执行；如需验证，请先规划具体用例。';
/** Persisted marker while waiting for a one-time zero-case finish review. */
export const ZERO_CASE_FINISH_REVIEW_PENDING_NOTE =
  '主 AI 在已探索页面且尚无用例时首次请求收尾，平台已附已探索页面的可测控件摘要要求复核一次。';
/** Persisted marker once the one-time review round was consumed without cases. */
export const ZERO_CASE_FINISH_REVIEW_CONSUMED_NOTE =
  '主 AI 已完成零用例收尾复核，仍未生成可执行用例。';
const MAX_ZERO_CASE_REVIEW_PAGES = 8;
const MAX_ZERO_CASE_REVIEW_BYTES = 2200;
const REVIEW_INPUT_ROLES = new Set([
  'textbox',
  'searchbox',
  'textarea',
  'text',
  'email',
  'password',
  'number',
  'search',
  'tel',
  'url',
  'date',
  'datetime-local',
  'time',
  'month',
  'week',
  'file',
  'color',
  'range',
  'combobox',
  'select',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'spinbutton',
  'slider',
  'form',
]);
const REVIEW_BUTTON_ROLES = new Set(['button', 'submit', 'reset']);
const REVIEW_BUTTON_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'image',
]);
const REVIEW_NON_INPUT_TYPES = new Set([
  'hidden',
  'button',
  'submit',
  'reset',
  'image',
]);
const EXPLICIT_NO_CASE_PATTERNS: readonly RegExp[] = [
  /(?:不|不要|别|无需|不用|不必|暂不|先不|不需)(?:需要)?(?:生成|编写|创建|设计|派发|派出|运行|执行|跑)(?:任何)?(?:测试)?(?:用例|测试|cases?)/iu,
  /\b(?:do\s+not|don't|no|without|skip)\s+(?:generat(?:e|ing)|creat(?:e|ing)|writ(?:e|ing)|run(?:ning)?|execut(?:e|ing)|dispatch(?:ing)?)\s+(?:any\s+)?(?:test\s+)?cases?\b/i,
];
const EXPLICIT_EXPLORE_ONLY_PATTERNS: readonly RegExp[] = [
  /(?<!(?:不|不要|别|并非|不是))(?:仅|只|仅仅|只需|仅需|只需要|仅需要|只要|单纯)(?:做|进行)?(?:页面|站点|菜单|路由|结构)?(?:探索|探查|踩点|盘点|梳理|摸底|浏览页面|查看页面|观察页面)/u,
  /\b(?:explore[- ]?only|(?:only|just)\s+(?:explore|browse|inspect|crawl|map|survey))\b/i,
];
const POSITIVE_TEST_OR_CASE_PATTERNS: readonly RegExp[] = [
  /(?:生成|编写|创建|设计|派发|派出|执行|运行)(?:并(?:生成|编写|创建|设计|派发|派出|执行|运行))?[^\n。；;，,]{0,16}(?:测试)?用例/u,
  /找(?:出)?(?:缺陷|bug|问题)|(?:回归|冒烟|验证|校验)[^\n。；;，,]{0,12}(?:功能|流程|表单|用例|测试)/iu,
  /\b(?:generat(?:e|ing)|creat(?:e|ing)|writ(?:e|ing)|run(?:ning)?|execut(?:e|ing)|dispatch(?:ing)?)\s+(?:(?:some|more|the|core|smoke|regression)\s+)*(?:test\s+)?cases?\b|\bfind\s+bugs?\b|\b(?:verify|validate|smoke[- ]?test|regression[- ]?test)\b/i,
];
const NEGATED_EXPLORE_ONLY_PATTERNS: readonly RegExp[] = [
  /(?:不|不要|别|并非|不是)(?:仅仅|只是|只|仅)(?:做|进行)?(?:页面|站点|菜单|路由|结构)?(?:探索|探查|踩点|盘点|梳理|摸底)/u,
  /\b(?:not|don't|do\s+not)\s+(?:only|just)\s+(?:explore|browse|inspect|crawl|map|survey)\b/i,
];

export interface ZeroCaseFinishReviewPage {
  url: string;
  title: string;
  inputs: number;
  buttons: number;
  navControls: number;
  sampleControls: string[];
}

export interface ZeroCaseFinishReview {
  exploredPageCount: number;
  omittedPages?: number;
  pages: ZeroCaseFinishReviewPage[];
  instruction: string;
}

type SessionWithTransientReview = SessionReport & {
  zeroCaseFinishReview?: ZeroCaseFinishReview;
};

function stripTransientSessionFields(
  session: SessionWithTransientReview,
): SessionReport {
  if (!('zeroCaseFinishReview' in session)) return session;
  const { zeroCaseFinishReview: _ignored, ...persisted } = session;
  return persisted;
}

export type ZeroCaseExploredGapMode =
  'reviewed' | 'no_testable_controls' | 'limit_reached';

export function formatZeroCaseExploredGap(
  exploredPageCount: number,
  rationale: string,
  mode: ZeroCaseExploredGapMode,
): string {
  const reason = limitPublicText(
    clean(rationale).replace(/\s+/gu, ' ').trim(),
    300,
  ).replace(/[。.]+$/u, '');
  const detail =
    mode === 'reviewed'
      ? '经复核提醒后仍确认收尾；未完成业务功能验证，不能视为通过'
      : mode === 'limit_reached'
        ? '已达用例预算或规划轮次上限，未再复核；未完成业务功能验证，不能视为通过'
        : '已探索页面未发现可交互表单、按钮、输入或同源导航控件；未完成业务功能验证，不能视为通过';
  return `已探索 ${exploredPageCount} 个页面但未生成可执行用例（${detail}）。规划器理由：${reason || '未给出具体理由'}。`;
}

export function isZeroCaseExploredGap(gap: string): boolean {
  return /^\s*已探索 \d+ 个页面但未生成可执行用例/u.test(gap);
}

function hasPendingZeroCaseFinishReviewNote(
  session: Pick<SessionReport, 'coverageGaps'>,
): boolean {
  return session.coverageGaps.some((gap) =>
    gap.includes(ZERO_CASE_FINISH_REVIEW_PENDING_NOTE),
  );
}

function hasZeroCaseFinishReviewOccurred(
  session: Pick<SessionReport, 'coverageGaps'>,
): boolean {
  return session.coverageGaps.some(
    (gap) =>
      gap.includes(ZERO_CASE_FINISH_REVIEW_PENDING_NOTE) ||
      gap.includes(ZERO_CASE_FINISH_REVIEW_CONSUMED_NOTE) ||
      isZeroCaseExploredGap(gap),
  );
}

/**
 * True only when the user's own objective/messages explicitly ask for an
 * explore-only session (no case generation/execution). Never scans project
 * knowledge, page observations, or planner rationale.
 * Note: `sources` carries `message:*` entries newest-first (from
 * `ORDER BY created_at DESC`), so reversing restores chronological override.
 */
export function isExplicitExploreOnlySession(
  objective: string,
  sources: readonly SessionSource[] = [],
): boolean {
  const userMessages = sources
    .filter(
      (source) =>
        source.kind === 'user_spec' && source.ref.startsWith('message:'),
    )
    .map((source) => source.text)
    .reverse();
  const utterances = [objective, ...userMessages]
    .map((text) => text.trim())
    .filter(Boolean);
  let exploreOnly = false;
  for (const text of utterances) {
    const explicitNoCases = EXPLICIT_NO_CASE_PATTERNS.some((pattern) =>
      pattern.test(text),
    );
    if (explicitNoCases) {
      exploreOnly = true;
      continue;
    }
    const positiveTest = POSITIVE_TEST_OR_CASE_PATTERNS.some((pattern) =>
      pattern.test(text),
    );
    const negatedExploreOnly = NEGATED_EXPLORE_ONLY_PATTERNS.some((pattern) =>
      pattern.test(text),
    );
    const explicitExploreOnly =
      !negatedExploreOnly &&
      EXPLICIT_EXPLORE_ONLY_PATTERNS.some((pattern) => pattern.test(text));
    if (explicitExploreOnly && !positiveTest) {
      exploreOnly = true;
    } else if (positiveTest || negatedExploreOnly) {
      exploreOnly = false;
    }
  }
  return exploreOnly;
}
type PlanFailureCode =
  | 'MODEL_OUTPUT_TRUNCATED'
  | 'VALIDATION_ERROR'
  | 'TARGET_NOT_ALLOWED'
  /** action=dispatch with nothing to dispatch; asked again once. */
  | 'EMPTY_DISPATCH';
/** Schema-path hints only; never model text, values or credentials. */
const SCHEMA_PATH_HINT = /^[A-Za-z0-9_./*:-]{1,200}$/;

function planFailure(
  reasonCode: PlanFailureCode,
  schemaErrors: readonly string[] | undefined,
): PlanFailure {
  if (schemaErrors === undefined) return { reasonCode, schemaErrors: [] };
  if (!Array.isArray(schemaErrors) || schemaErrors.length > 6)
    throw new StorageError('VALIDATION_ERROR');
  const checked: string[] = [];
  for (const entry of schemaErrors) {
    if (typeof entry !== 'string' || !SCHEMA_PATH_HINT.test(entry))
      throw new StorageError('VALIDATION_ERROR');
    checked.push(entry);
  }
  return { reasonCode, schemaErrors: checked };
}

export interface PlanFailure {
  reasonCode: PlanFailureCode;
  schemaErrors: string[];
  /** The model service refused the request (HTTP 4xx); there was no output. */
  providerStatus?: number;
}
const clean = (value: string) =>
  sanitizeText(value).replace(
    /((?:密码|口令|password|secret|api[_ -]?key)\s*[:：=]\s*)\S+/gi,
    '$1[redacted]',
  );
const limitPublicText = (value: string, max: number) =>
  Array.from(value.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'))
    .slice(0, max)
    .join('');

/** Gaps restated with other spacing or punctuation are one gap; the first
 * wording is kept, in order. Each is bounded by the contract (2000). */
export function distinctGaps(
  gaps: readonly string[],
  sanitize: (gap: string) => string = clean,
): string[] {
  const seen = new Map<string, string>();
  for (const gap of gaps) {
    const text = limitPublicText(sanitize(gap).trim(), 2000);
    const key = text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
    if (key && !seen.has(key)) seen.set(key, text);
  }
  return [...seen.values()];
}

const REPEAT_MARK = /（×(\d+)）$/u;
/**
 * Put each gap that reports the same event again (another explore or sign-in
 * that failed the same way) once, with its total count as "…（×3）" when it
 * happened more than once, instead of collapsing the repeats. The gap moves to
 * the end so the latest stays in view; an earlier count is replaced.
 */
export function withRepeatCounts(
  gaps: readonly string[],
  counts: readonly (readonly [gap: string, count: number])[],
): string[] {
  let out = [...gaps];
  for (const [gap, count] of counts) {
    out = out.filter((existing) => existing.replace(REPEAT_MARK, '') !== gap);
    out.push(count > 1 ? `${gap}（×${count}）` : gap);
  }
  return out;
}

function sourceWriteNote(
  action: NonNullable<CaseWriteHold['unknown']>,
  caseId?: string,
): string {
  const source =
    action.sourceCaseId && action.sourceCaseId !== caseId
      ? `来源用例 ${action.sourceCaseId}：`
      : '';
  return `${source}${writeReconciliationNote(action)}`;
}

function unknownCaseWriteGaps(
  holds: Iterable<[string, CaseWriteHold]>,
): string[] {
  return [...holds].flatMap(([caseId, { unknown }]) =>
    unknown ? [`用例（${caseId}）：${sourceWriteNote(unknown, caseId)}`] : [],
  );
}

function unknownRetestWriteGaps(
  ids: readonly string[],
  holds?: Readonly<Record<string, CaseWriteHold>>,
): string[] {
  return ids.flatMap((findingId) => {
    const unknown = holds?.[findingId]?.unknown;
    return unknown
      ? [`复测缺陷（${findingId}）：${sourceWriteNote(unknown)}`]
      : [];
  });
}

// A model overview is unstructured and can claim a held check was verified.
// This stable replacement stays true even after a pending-only hold clears.
export const WRITE_HELD_SESSION_SUMMARY =
  '请以各用例与复测的当前结论为准，历史执行记录仅供追溯。';

export function writeUncertainVerdict(record: CaseRecord): boolean {
  return ['ACTION_WRITE_PENDING', 'ACTION_OUTCOME_UNKNOWN'].includes(
    record.verdict?.reasonCode ?? '',
  );
}

type WriteWait = NonNullable<SessionReport['writeWait']>;

function extendWriteWait(
  previous: WriteWait | undefined,
  findingIds: readonly string[],
  caseIds: readonly string[] = [],
): WriteWait {
  return {
    deadlineAt:
      previous?.deadlineAt ??
      new Date(Date.now() + WRITE_HOLD_WAIT_MS).toISOString(),
    findingIds: [...new Set([...(previous?.findingIds ?? []), ...findingIds])],
    caseIds: [...new Set([...(previous?.caseIds ?? []), ...caseIds])],
    reportCaseIds: previous?.reportCaseIds ?? [],
    reproductionFindingIds: previous?.reproductionFindingIds ?? [],
  };
}

function waitingForWrites(wait: WriteWait | undefined): boolean {
  return Boolean(
    wait &&
    (wait.findingIds.length ||
      wait.caseIds.length ||
      wait.reportCaseIds.length ||
      wait.reproductionFindingIds.length),
  );
}

function canonicalFindingId(
  id: string,
  aliases: Readonly<Record<string, string>>,
): string {
  return aliases[id.toLowerCase()] ?? id.toLowerCase();
}

async function findingAliases(
  client: PoolClient,
  run: Run,
  ids: readonly string[],
): Promise<Record<string, string>> {
  const groups = await resolveFindingGroups(client, run.projectId, ids);
  return Object.fromEntries(
    [...groups.values()].flatMap(({ findingId, memberIds }) =>
      memberIds.map((id) => [id, findingId] as const),
    ),
  );
}

function retestClaims(
  session: SessionReport,
  aliases: Readonly<Record<string, string>>,
): Set<string> {
  return new Set(
    (session.retests ?? []).map(({ findingId }) =>
      canonicalFindingId(findingId, aliases),
    ),
  );
}

function retestTarget(
  run: Run,
  row: { document: unknown; first_case: unknown },
  requested: boolean,
): RetestTarget {
  const finding = parseContract('Finding', row.document);
  const first = row.first_case
    ? parseContract('CaseDefinition', row.first_case)
    : null;
  return {
    finding,
    entryUrl: first ? sessionEntryUrl(first, run.targetUrl) : null,
    requiresLogin: first ? first.requiresLogin !== false : true,
    ...(requested ? { requested: true } : {}),
  };
}

/** Look up only earlier, named subjects; never turn a same-run reproduction
 * into a retest row. */
async function readRetestTargets(
  client: PoolClient,
  run: Run,
  ids: readonly string[],
): Promise<RetestTarget[]> {
  if (!ids.length) return [];
  return (
    await client.query<{ document: unknown; first_case: unknown }>(
      `SELECT f.document, c.document AS first_case FROM findings f
       LEFT JOIN run_cases c ON c.project_id=f.project_id
         AND c.id::text=f.document->'caseIds'->>0
       WHERE f.project_id=$1 AND f.run_id<>$2 AND f.id = ANY($3::uuid[])
       ORDER BY f.id`,
      [run.projectId, run.id, ids],
    )
  ).rows.map((row) => retestTarget(run, row, true));
}

type DeferredWriteScope = Pick<WriteWait, 'findingIds' | 'caseIds'>;

/** These are the exact executable decisions deferred by a planner round or
 * by finalization of an unattempted named retest. Positions in the marker
 * are consumed when settled, so only one review is owed for that transition. */
async function checkDeferredWrites(
  client: PoolClient,
  run: Run,
  session: SessionReport,
  wait: WriteWait,
): Promise<{ session: SessionReport; cleared: boolean }> {
  const findingHolds = await readFindingWriteHolds(
    client,
    run,
    wait.findingIds,
    'decision',
  );
  const caseHolds = await readCaseWriteHolds(
    client,
    run,
    wait.caseIds,
    'decision',
  );
  const expired = Date.now() >= Date.parse(wait.deadlineAt);
  const blocked: DeferredWriteScope = { findingIds: [], caseIds: [] };
  const gaps: string[] = [];
  const inconclusive: string[] = [];
  let cleared = false;
  const check = (
    id: string,
    hold: CaseWriteHold | undefined,
    kind: keyof DeferredWriteScope,
  ) => {
    if (!hold) {
      cleared = true;
      return;
    }
    if (!hold.unknown && !expired) {
      blocked[kind].push(id);
      return;
    }
    const label = kind === 'findingIds' ? '复测缺陷' : '用例重跑';
    gaps.push(
      hold.unknown
        ? `${label}（${id}）未执行：${writeReconciliationNote(hold.unknown)}`
        : `${label}（${id}）未执行：在等待时限内未取得关联写入结果，没有结论。`,
    );
    if (kind === 'findingIds') inconclusive.push(id);
  };
  for (const id of wait.findingIds)
    check(id, findingHolds.get(id), 'findingIds');
  for (const id of wait.caseIds) check(id, caseHolds.get(id), 'caseIds');
  if (!cleared && !gaps.length) return { session, cleared };

  const retests = [...(session.retests ?? [])];
  if (inconclusive.length && retests.length < 50) {
    // Do not replace an actual attempt just because its source or a peer
    // later acquired a hold. Only create lines for unattempted retests.
    const aliases = await findingAliases(client, run, [
      ...inconclusive,
      ...retests.map(({ findingId }) => findingId),
    ]);
    const claimed = retestClaims(session, aliases);
    const unclaimed = [
      ...new Set(inconclusive.map((id) => canonicalFindingId(id, aliases))),
    ].filter((id) => !claimed.has(id));
    for (const { finding } of await readRetestTargets(client, run, unclaimed)) {
      if (retests.length >= 50) break;
      retests.push({
        findingId: finding.id,
        title: finding.title.slice(0, 200),
        caseId: null,
        outcome: 'inconclusive',
        recurrenceFindingId: null,
      });
    }
  }
  return {
    cleared,
    session: {
      ...session,
      writeWait: { ...wait, ...blocked },
      coverageGaps: distinctGaps([...session.coverageGaps, ...gaps]).slice(
        -100,
      ),
      ...(retests.length ? { retests } : {}),
    },
  };
}

async function readSessionCases(
  client: PoolClient,
  run: Run,
  ids?: readonly string[],
): Promise<CaseRecord[]> {
  if (ids?.length === 0) return [];
  const rows = (
    await client.query<{
      definition: unknown;
      verdict: unknown;
      outcome: string;
    }>(
      ids
        ? 'SELECT definition, verdict, outcome FROM public.run_case_records($1, $2, $3::uuid[])'
        : 'SELECT definition, verdict, outcome FROM public.run_case_records($1, $2)',
      ids ? [run.projectId, run.id, ids] : [run.projectId, run.id],
    )
  ).rows;
  return rows.map((row) =>
    parseContract('CaseRecord', { ...row, verdict: row.verdict ?? null }),
  );
}

// Terminal runs freeze updated_at at the transition. RunRepository stores
// canonical display URLs, so the scheme and authority identify the origin.
export async function readPreviousPageHistory(
  client: PoolClient,
  run: Run,
): Promise<{ snapshots: BrowserSnapshot[]; cases: CaseRecord[] }> {
  const previousRunId = run.effectiveConfig.previousRunId;
  if (previousRunId === run.id) return { snapshots: [], cases: [] };
  const now = Date.now();
  const prior = (
    await client.query<{ id: string }>(
      previousRunId
        ? `SELECT r.id FROM runs r
           WHERE r.project_id=$1 AND r.id=$2 AND run_visible(r.project_id,r.id)
             AND r.status IN ('completed','failed','cancelled')`
        : `SELECT r.id FROM runs r
           JOIN runs cur ON cur.project_id=r.project_id AND cur.id=$2
           WHERE r.project_id=$1 AND r.id<>cur.id
             AND r.status IN ('completed','failed','cancelled')
             AND r.updated_at BETWEEN $3 AND $4
             AND r.environment_id IS NOT DISTINCT FROM cur.environment_id
             AND r.environment_version IS NOT DISTINCT FROM cur.environment_version
             AND split_part(r.display_url,'/',1)=split_part(cur.display_url,'/',1)
             AND split_part(r.display_url,'/',3)=split_part(cur.display_url,'/',3)
             AND run_visible(r.project_id,r.id)
           ORDER BY r.updated_at DESC,r.id DESC LIMIT 1`,
      previousRunId
        ? [run.projectId, previousRunId]
        : [
            run.projectId,
            run.id,
            new Date(now - KNOWN_PAGE_FACTS_TTL_MS),
            new Date(now),
          ],
    )
  ).rows[0];
  if (!prior) return { snapshots: [], cases: [] };
  const snapshots = (
    await client.query<{ document: BrowserSnapshot }>(
      `SELECT document FROM page_snapshots
       WHERE project_id=$1 AND run_id=$2 AND auth_session_id IS NULL
         AND document->>'redacted'='true'
       ORDER BY document->>'capturedAt' DESC,id DESC LIMIT 40`,
      [run.projectId, prior.id],
    )
  ).rows.map(({ document }) => document);
  const cases = (
    await client.query<{
      definition: unknown;
      verdict: unknown;
      outcome: string;
    }>(
      // Keep the existing history of blockers even after a long string of passes.
      `SELECT definition,verdict,outcome FROM (
         SELECT definition,verdict,outcome,row_number() OVER (
           PARTITION BY outcome IN ('passed','issue_found')
           ORDER BY verdict->>'createdAt' DESC NULLS LAST,id DESC
         ) AS position
         FROM public.run_case_records($1,$2)
         WHERE outcome IN ('blocked','inconclusive','passed','issue_found')
       ) recent WHERE position <= 100
       ORDER BY verdict->>'createdAt' DESC NULLS LAST`,
      [run.projectId, prior.id],
    )
  ).rows.map((row) =>
    parseContract('CaseRecord', { ...row, verdict: row.verdict ?? null }),
  );
  if (previousRunId) return { snapshots, cases };
  // A long run can finish recently with observations older than the facts TTL.
  const fresh = (timestamp: string) => {
    const at = Date.parse(timestamp);
    return at >= now - KNOWN_PAGE_FACTS_TTL_MS && at <= now + 60_000;
  };
  return {
    snapshots: snapshots.filter((s) => fresh(s.capturedAt)),
    cases: cases.filter((c) => c.verdict && fresh(c.verdict.createdAt)),
  };
}

/** v4 did not store a verdict ID. A copied-forward session.updated cannot
 * publish a later execution's verdict: its first matching publication must
 * postdate that verdict. Compare immutable event sequence numbers. */
async function bindLegacyRetestVerdicts(
  client: PoolClient,
  run: Run,
  session: SessionReport,
  cases: readonly CaseRecord[],
): Promise<SessionReport> {
  const byId = new Map(cases.map((c) => [c.definition.id, c]));
  const legacy = (session.retests ?? []).flatMap((retest) => {
    if (retest.verdictId || !retest.caseId) return [];
    const result = conclusiveCaseRetest(byId.get(retest.caseId));
    return result && result.outcome === retest.outcome
      ? [
          {
            case_id: retest.caseId,
            finding_id: retest.findingId,
            outcome: result.outcome,
            verdict_id: result.verdictId,
          },
        ]
      : [];
  });
  if (!legacy.length) return session;
  const { rows } = await client.query<{ verdict_id: string }>(
    `SELECT legacy.verdict_id
     FROM jsonb_to_recordset($3::jsonb) AS legacy(case_id text,finding_id text,outcome text,verdict_id text)
     WHERE EXISTS (
       SELECT 1 FROM run_events latest
       WHERE latest.project_id=$1 AND latest.run_id=$2 AND latest.type='case.result'
         AND latest.payload->'verdict'->>'id'=legacy.verdict_id
         AND EXISTS (SELECT 1 FROM run_events prior WHERE prior.project_id=$1 AND prior.run_id=$2
           AND prior.seq<latest.seq AND prior.type='case.result'
           AND prior.payload->'definition'->>'id'=legacy.case_id
           AND prior.payload->>'outcome' IN ('passed','issue_found'))
         AND COALESCE((SELECT min(published.seq) FROM run_events published
           WHERE published.project_id=$1 AND published.run_id=$2 AND published.type='session.updated'
             AND published.payload->'retests' @> jsonb_build_array(jsonb_build_object(
               'findingId',legacy.finding_id,'caseId',legacy.case_id,'outcome',legacy.outcome))), 0) < latest.seq
     )`,
    [run.projectId, run.id, JSON.stringify(legacy)],
  );
  const newer = new Set(rows.map(({ verdict_id }) => verdict_id));
  const published = new Map(
    legacy
      .filter(({ verdict_id }) => !newer.has(verdict_id))
      .map(({ case_id, verdict_id }) => [case_id, verdict_id]),
  );
  return {
    ...session,
    retests: session.retests!.map((retest) => {
      const verdictId = retest.caseId
        ? published.get(retest.caseId)
        : undefined;
      return verdictId ? { ...retest, verdictId } : retest;
    }),
  };
}

/** Only the latest valid execution can be waiting for a retest assertion.
 * A new assertion checks its exact decision relationships; a published one
 * remains historical and only checks its own/source writes for reporting. */
async function readReportWaitAssertions(
  client: PoolClient,
  run: Run,
  session: SessionReport,
  caseIds: readonly string[],
) {
  const cases = await readSessionCases(client, run, caseIds);
  session = await bindLegacyRetestVerdicts(client, run, session, cases);
  const retests = session.retests ?? [];
  const candidates = [...retestAssertions(retests, cases, {})];
  const decisionHolds = await readCaseWriteHolds(
    client,
    run,
    candidates.flatMap(([id, a]) => (!a.published && !a.frozen ? [id] : [])),
    'decision',
  );
  const reportHolds = await readCaseWriteHolds(
    client,
    run,
    candidates.flatMap(([id, a]) => (a.published ? [id] : [])),
    'report',
  );
  return {
    session,
    assertions: retestAssertions(retests, cases, {
      caseWriteHolds: Object.fromEntries(reportHolds),
      caseDecisionWriteHolds: Object.fromEntries(decisionHolds),
    }),
  };
}

function updateWaitingRetests(
  session: SessionReport,
  assertions: ReturnType<typeof retestAssertions>,
  expired: boolean,
) {
  const gaps: string[] = [];
  const retests = session.retests?.map((retest) => {
    const assertion = retest.caseId ? assertions.get(retest.caseId) : undefined;
    if (!assertion || assertion.published || !isPendingRetest(assertion))
      return retest;
    if (expired) {
      gaps.push(
        `复测缺陷（${retest.findingId}）：在等待时限内未取得关联写入结果，没有结论。`,
      );
      return freezeRetest(retest, assertion.verdictId);
    }
    if (retest.outcome === 'pending') return retest;
    const { verdictId: _verdictId, ...undecided } = retest;
    return {
      ...undecided,
      outcome: 'pending' as const,
      recurrenceFindingId: null,
    };
  });
  return { retests, gaps };
}

/** Record an observed expiry even if an active manager prevents dispatch.
 * Never extend the wait or freeze another case merely because a peer is held. */
async function recheckExpiredReportWait(
  client: PoolClient,
  run: Run,
  session: SessionReport,
): Promise<SessionReport> {
  const wait = session.writeWait;
  if (
    !wait?.reportCaseIds.length ||
    session.status === 'complete' ||
    Date.now() < Date.parse(wait.deadlineAt)
  )
    return session;
  const checked = await readReportWaitAssertions(
    client,
    run,
    session,
    wait.reportCaseIds,
  );
  const { retests, gaps } = updateWaitingRetests(
    checked.session,
    checked.assertions,
    true,
  );
  return {
    ...checked.session,
    ...(retests ? { retests } : {}),
    writeWait: { ...wait, reportCaseIds: [] },
    coverageGaps: distinctGaps([...session.coverageGaps, ...gaps]).slice(-100),
  };
}

async function readSessionFindings(
  client: PoolClient,
  run: Run,
): Promise<Finding[]> {
  return (
    await client.query<{ document: unknown }>(
      'SELECT document FROM findings WHERE project_id=$1 AND run_id=$2 ORDER BY id',
      [run.projectId, run.id],
    )
  ).rows.map((row) => parseContract('Finding', row.document));
}

/** If the write cleared after planning, the first verified recurrence may
 * be published at closure. Persist the same exact link a clear plan would. */
function linkNewRetestRecurrences(
  client: PoolClient,
  run: Run,
  retests: readonly SessionRetest[],
  findings: readonly Finding[],
  assertions: ReturnType<typeof retestAssertions>,
  aliases: Readonly<Record<string, string>>,
): Promise<string[]> {
  const caseSources = new Map(
    retests.flatMap((r) => {
      const assertion = r.caseId ? assertions.get(r.caseId) : undefined;
      return r.caseId &&
        r.outcome === 'recurred' &&
        assertion &&
        !assertion.published
        ? [[r.caseId, canonicalFindingId(r.findingId, aliases)] as const]
        : [];
    }),
  );
  return mergeSessionFindings(
    client,
    run,
    retestRecurrenceLinks(findings, caseSources),
  );
}

interface ObservedExplorations {
  exploredUrls: string[];
  signedOutExploredUrls: string[];
  byTask: Map<string, string[]>;
  /** Snapshots the finished explorers saved, sign-in pages included. */
  snapshots: number;
}

async function observedExplorationUrls(
  client: PoolClient,
  run: Run,
  jobs: readonly JobRow[],
): Promise<ObservedExplorations> {
  const explorers = jobs.filter(
    (job) =>
      job.role === 'explorer' &&
      !['queued', 'running', 'waiting'].includes(job.status),
  );
  if (!explorers.length)
    return {
      exploredUrls: [],
      signedOutExploredUrls: [],
      byTask: new Map(),
      snapshots: 0,
    };
  const byId = new Map(explorers.map((job) => [job.id, job]));
  const rows =
    // Every tick advances the session: read three fields, not the snapshot.
    (
      await client.query<{
        task_id: string;
        display_url: string | null;
        redacted: boolean | null;
        sign_in: boolean;
      }>(
        `SELECT task_id,document->>'displayUrl' AS display_url,
              (document->>'redacted')::boolean AS redacted,
              auth_session_id IS NOT NULL AS sign_in
       FROM page_snapshots
       WHERE project_id=$1 AND run_id=$2 AND task_id=ANY($3::uuid[])
       ORDER BY task_id,document->>'capturedAt',id`,
        [run.projectId, run.id, explorers.map((job) => job.id)],
      )
    ).rows;
  const signedIn = new Set<string>();
  const signedOut = new Set<string>();
  const seen = new Map<string, Set<string>>();
  const pastSignIn = new Set<string>();
  for (const {
    task_id: taskId,
    display_url: shown,
    redacted,
    sign_in,
  } of rows) {
    if (!byId.has(taskId) || redacted !== true || typeof shown !== 'string')
      continue;
    try {
      const url = displayUrl(shown);
      const job = byId.get(taskId)!;
      // Every page a snapshot shows was seen, sign-in pages included (the
      // last sign-in snapshot is often the landing page after signing in).
      (job.result?.['signedOut'] === true ? signedOut : signedIn).add(url);
      const urls = seen.get(taskId) ?? new Set<string>();
      urls.add(url);
      seen.set(taskId, urls);
      if (!sign_in) pastSignIn.add(taskId);
    } catch {
      // A malformed snapshot URL cannot prove that a page was observed.
    }
  }
  // The task's own target counts as explored only when the task got past
  // signing in or a snapshot shows that very address. A target that
  // redirected elsewhere is then not dispatched again, and a sign-in that
  // never left the login page does not mark the target as seen.
  const byTask = new Map<string, string[]>();
  for (const [taskId, urls] of seen) {
    const job = byId.get(taskId)!;
    const entry = job.result?.['entryUrl'];
    let target: string | null;
    try {
      target = typeof entry === 'string' ? displayUrl(entry) : null;
    } catch {
      target = null;
    }
    if (!pastSignIn.has(taskId) && !(target && urls.has(target))) continue;
    if (target)
      (job.result?.['signedOut'] === true ? signedOut : signedIn).add(target);
    byTask.set(taskId, [...urls]);
  }
  return {
    exploredUrls: [...signedIn],
    signedOutExploredUrls: [...signedOut],
    byTask,
    snapshots: rows.length,
  };
}

const reasonCodeOf = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(value)
    ? value
    : null;
const recordOf = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Why a finished explore produced no page (its sign-in failure, failure or
 * browser code), or null when it produced one. */
function exploreFailure(
  job: JobRow,
  observedTasks: ReadonlyMap<string, readonly string[]>,
): { code: string; detail: string | null } | null {
  const result = job.result ?? {};
  if ((observedTasks.get(job.id)?.length ?? 0) > 0) return null;
  if (Array.isArray(result['pages']) && result['pages'].length > 0) return null;
  const signIn = recordOf(result['signInFailure']);
  const failure = recordOf(result['failure']);
  const warning = Array.isArray(result['warnings'])
    ? result['warnings'].find(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      )
    : undefined;
  const code =
    (signIn ? (reasonCodeOf(signIn['reasonCode']) ?? 'AUTH_FAILED') : null) ??
    reasonCodeOf(failure?.['code']) ??
    reasonCodeOf(result['browserFailureCode']) ??
    'NO_OBSERVATION';
  const text =
    (typeof signIn?.['text'] === 'string' ? signIn['text'] : null) ??
    (typeof failure?.['detail'] === 'string' ? failure['detail'] : null) ??
    warning ??
    null;
  return { code, detail: text ? safeWriteText(text, 200) || null : null };
}

/**
 * Explore targets (address plus signed-in/out) whose latest
 * EXPLORE_FAILURE_STOP_LIMIT or more finished explores all failed with the
 * same non-transient reason and produced no page, oldest finish first. A page
 * resets the count; a different reason starts a new one; transient provider
 * or contention failures neither count nor reset it. Interrupted or cancelled
 * explores say nothing about the target and are skipped.
 */
export function exploreStopLosses(
  jobs: readonly JobRow[],
  observedTasks: ReadonlyMap<string, readonly string[]>,
): ExploreStopLoss[] {
  const finishedAt = (job: JobRow) => {
    const value = (job as JobRow & { finished_at?: unknown }).finished_at;
    const time =
      value instanceof Date
        ? value.getTime()
        : typeof value === 'string'
          ? Date.parse(value)
          : Number.NaN;
    return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
  };
  const finished = jobs
    .filter(
      (job) =>
        job.role === 'explorer' &&
        !job.case_id &&
        (job.status === 'succeeded' || job.status === 'failed') &&
        String(job.result?.['stage'] ?? job.document.summary) === 'explore',
    )
    .map((job, index) => ({ job, index, at: finishedAt(job) }))
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const streaks = new Map<string, ExploreStopLoss>();
  for (const { job } of finished) {
    const entry = job.result?.['entryUrl'];
    if (typeof entry !== 'string') continue;
    let url: string;
    try {
      url = displayUrl(entry);
    } catch {
      continue;
    }
    const signedOut = job.result?.['signedOut'] === true;
    const key = `${signedOut ? 'out' : 'in'}:${url}`;
    const failure = exploreFailure(job, observedTasks);
    if (!failure) {
      streaks.delete(key);
      continue;
    }
    if (TRANSIENT_FAILURE_CODES.has(failure.code)) continue;
    const current = streaks.get(key);
    const same = current?.reasonCode === failure.code;
    streaks.set(key, {
      url,
      signedOut,
      reasonCode: failure.code,
      failures: same ? current!.failures + 1 : 1,
      detail: failure.detail ?? (same ? current!.detail : null),
    });
  }
  return [...streaks.values()]
    .filter((target) => target.failures >= EXPLORE_FAILURE_STOP_LIMIT)
    .slice(0, 10);
}

type SignInFailureSummary = Pick<
  SessionContext['signIn'],
  | 'failed'
  | 'lastFailure'
  | 'blockedNonCredential'
  | 'lastNonCredentialFailure'
  | 'breakerOpen'
>;

/**
 * This session's sign-ins that ended their task. failed counts only those
 * actually refused: the server ended the login session as credentials_invalid,
 * or the sign-in agent itself concluded it cannot sign in (AGENT_LOGIN_BLOCKED,
 * e.g. a rejected password whose page text the breaker vocabulary does not
 * know). Provider failures and account contention keep their own codes, are
 * retried, and otherwise become coverage gaps; they never become account asks.
 * Any other ended sign-in (a browser that could not start, the open credential
 * breaker, an unreachable login page) is counted apart as
 * blockedNonCredential, so the planner sees it without being allowed to ask.
 */
async function authProfileLoginBreakerOpen(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'id' | 'effectiveConfig'>,
): Promise<boolean> {
  if (
    run.effectiveConfig.authProfileVersion === null ||
    run.effectiveConfig.authProfileVersion === undefined
  )
    return false;
  return (
    (
      await client.query<{ open: boolean }>(
        `SELECT public.auth_profile_login_breaker_open(
           r.project_id,p.id,p.version
         ) AS open
         FROM runs r
         JOIN auth_profiles p ON p.project_id=r.project_id
           AND p.id=r.auth_profile_id AND p.deleted_at IS NULL AND NOT p.revoked
         WHERE r.project_id=$1 AND r.id=$2`,
        [run.projectId, run.id],
      )
    ).rows[0]?.open === true
  );
}

async function readSignInFailures(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'id' | 'effectiveConfig'>,
): Promise<SignInFailureSummary> {
  const row = (
    await client.query<{
      failed: number;
      last_failure: string | null;
      blocked_non_credential?: number | null;
      last_non_credential_code?: string | null;
      last_non_credential_text?: string | null;
    }>(
      `SELECT (count(*) FILTER (WHERE f.credential))::integer AS failed,
              (array_agg(f.text ORDER BY f.finished_at DESC NULLS LAST,f.id DESC)
                FILTER (WHERE f.credential))[1] AS last_failure,
              (count(*) FILTER (WHERE NOT f.credential AND NOT f.transient))::integer
                AS blocked_non_credential,
              (array_agg(f.code ORDER BY f.finished_at DESC NULLS LAST,f.id DESC)
                FILTER (WHERE NOT f.credential AND NOT f.transient))[1]
                AS last_non_credential_code,
              (array_agg(f.text ORDER BY f.finished_at DESC NULLS LAST,f.id DESC)
                FILTER (WHERE NOT f.credential AND NOT f.transient))[1]
                AS last_non_credential_text
       FROM (
         SELECT j.id,j.finished_at,
                j.result->'signInFailure'->>'text' AS text,
                COALESCE(j.result->'signInFailure'->>'reasonCode','AUTH_FAILED') AS code,
                COALESCE(j.result->'signInFailure'->>'reasonCode','AUTH_FAILED')
                  = ANY($3::text[]) AS transient,
                (j.result->'signInFailure'->>'reasonCode'
                   IS NOT DISTINCT FROM 'AGENT_LOGIN_BLOCKED'
                 OR EXISTS (
                   SELECT 1 FROM auth_execution_sessions s
                   WHERE s.project_id=j.project_id AND s.run_id=j.run_id
                     AND s.task_id=j.id AND s.purpose='initializer'
                     AND s.end_reason='credentials_invalid'
                 )) AS credential
         FROM jobs j
         WHERE j.project_id=$1 AND j.run_id=$2
           AND j.role IN ('explorer','executor','reproducer')
           AND j.result ? 'signInFailure'
       ) f`,
      [run.projectId, run.id, [...TRANSIENT_FAILURE_CODES]],
    )
  ).rows[0];
  const code = reasonCodeOf(row?.last_non_credential_code);
  const text = row?.last_non_credential_text;
  const breakerOpen = await authProfileLoginBreakerOpen(client, run);
  return {
    failed: row?.failed ?? 0,
    lastFailure: row?.last_failure ?? null,
    blockedNonCredential: row?.blocked_non_credential ?? 0,
    breakerOpen,
    lastNonCredentialFailure: code
      ? {
          reasonCode: code,
          text: text ? safeWriteText(text, 300) || null : null,
        }
      : null,
  };
}

/** Resolve only a few completed explorer handoffs and prove each referenced
 * snapshot belongs to its producing task. Use the refused observation, not
 * the latest unrelated page or a private sign-in observation. */
async function readOwnedExploreWriteRefusals(
  client: PoolClient,
  run: Run,
  jobs: readonly JobRow[],
): Promise<ExplorerWriteRefusal[]> {
  const candidates = jobs
    .filter(
      (job) =>
        job.status === 'succeeded' &&
        !job.case_id &&
        job.result?.['stage'] === 'explore',
    )
    .flatMap((job) =>
      readExplorerWriteRefusals(job.result?.['exploreWriteRefusals'])
        .reverse()
        .map((ref) => ({ taskId: job.id, ref })),
    )
    .slice(0, EXPLORE_WRITE_REFUSAL_LIMIT * 4);
  if (!candidates.length) return [];
  const { rows } = await client.query<{
    id: string;
    task_id: string;
    document: BrowserSnapshot;
  }>(
    `SELECT id,task_id,document FROM page_snapshots
     WHERE project_id=$1 AND run_id=$2 AND auth_session_id IS NULL
       AND id=ANY($3::uuid[]) AND task_id=ANY($4::uuid[])`,
    [
      run.projectId,
      run.id,
      [...new Set(candidates.map(({ ref }) => ref.snapshotId))],
      [...new Set(candidates.map(({ taskId }) => taskId))],
    ],
  );
  const owned = new Map(
    rows.map(({ id, task_id, document }) => [`${task_id}:${id}`, document]),
  );
  const distinct = new Map<string, ExplorerWriteRefusal>();
  for (const { taskId, ref } of candidates) {
    const snapshot = owned.get(`${taskId}:${ref.snapshotId}`);
    if (
      snapshot?.snapshotId !== ref.snapshotId ||
      !Array.isArray(snapshot.nodes)
    )
      continue;
    const node = snapshot.nodes[ref.controlIndex - 1];
    if (!node) continue;
    const actual = makeExplorerWriteRefusal(snapshot, node, ref.kind);
    const key = explorerWriteRefusalKey(ref);
    if (!actual || explorerWriteRefusalKey(actual) !== key || distinct.has(key))
      continue;
    distinct.set(key, actual);
    if (distinct.size === EXPLORE_WRITE_REFUSAL_LIMIT) break;
  }
  return [...distinct.values()];
}

function retainVerifiedOrder(
  previous: readonly string[],
  observed: readonly string[],
): string[] {
  const remaining = new Set(observed);
  const retained = previous.filter((url) => {
    if (!remaining.has(url)) return false;
    remaining.delete(url);
    return true;
  });
  return [...retained, ...[...remaining].sort()];
}

function reconcileExploredUrls(
  session: SessionReport,
  observed: Pick<
    ObservedExplorations,
    'exploredUrls' | 'signedOutExploredUrls'
  >,
): SessionReport {
  const previousExplored = session.exploredUrls ?? [];
  const previousSignedOut = session.signedOutExploredUrls ?? [];
  const exploredUrls = retainVerifiedOrder(
    previousExplored,
    observed.exploredUrls,
  );
  const signedOutExploredUrls = retainVerifiedOrder(
    previousSignedOut,
    observed.signedOutExploredUrls,
  );
  if (
    JSON.stringify(exploredUrls) === JSON.stringify(previousExplored) &&
    JSON.stringify(signedOutExploredUrls) ===
      JSON.stringify(previousSignedOut) &&
    (session.signedOutExploredUrls !== undefined ||
      !signedOutExploredUrls.length)
  )
    return session;
  return {
    ...session,
    exploredUrls,
    ...(session.signedOutExploredUrls !== undefined ||
    signedOutExploredUrls.length
      ? { signedOutExploredUrls }
      : {}),
  };
}

function observationUrlsInPlanContext(context: SessionContext): string[] {
  const projection = sessionModelContext(context, 'plan');
  const urls = new Set<string>();
  const observations = projection['observations'];
  if (Array.isArray(observations))
    for (const observation of observations) {
      if (!observation || typeof observation !== 'object') continue;
      const url = (observation as Record<string, unknown>)['displayUrl'];
      if (typeof url === 'string') urls.add(url);
    }

  // The planner also receives observation citations in sources[]. The legacy
  // context compactor keeps up to eight sources independently of observations,
  // so a fifth page can be absent from observations but still present here.
  const sources = projection['sources'];
  if (!Array.isArray(sources)) return [...urls];
  const snapshots = new Map(
    context.observations.map((observation) => [
      `observation:${observation.snapshotId}`,
      observation,
    ]),
  );
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const row = source as Record<string, unknown>;
    if (typeof row['ref'] !== 'string' || typeof row['text'] !== 'string')
      continue;
    const observation = snapshots.get(row['ref']);
    if (
      observation &&
      row['text'].includes(JSON.stringify(observation.displayUrl))
    )
      urls.add(observation.displayUrl);
  }
  return [...urls];
}

function plannerPageKey(raw: string): string {
  const shown = plannerDisplayUrl(raw);
  if (!shown) return '';
  try {
    const url = new URL(shown);
    const path = url.pathname
      .split('/')
      .map((segment) =>
        isTokenLikePathSegment(segment) ? '[redacted]' : segment,
      )
      .join('/');
    const full = `${url.origin}${path}`;
    return full.length <= PLANNER_HREF_LIMIT ? full : '';
  } catch {
    return '';
  }
}

export function buildKnownPageFacts(
  snapshots: readonly BrowserSnapshot[],
  cases: readonly CaseRecord[],
  allowedOrigins: readonly string[],
  fallbackUrl: string,
  now = Date.now(),
): PlannerPageFact[] {
  const origins = new Set(allowedOrigins.map((origin) => origin.toLowerCase()));
  const keyFor = (raw: string): string => {
    const shown = plannerDisplayUrl(raw);
    if (!shown) return '';
    try {
      const parsed = new URL(shown);
      if (!origins.has(parsed.origin.toLowerCase())) return '';
      return plannerPageKey(shown);
    } catch {
      return '';
    }
  };
  const pageFacts = new Map<string, PlannerPageFact & { at: number }>();
  const numberSet = (text: string, pattern: RegExp): number | undefined => {
    const values = new Set<number>();
    for (const [, raw] of text.matchAll(pattern)) {
      const value = Number(raw!.replace(/,/g, ''));
      if (Number.isSafeInteger(value) && value >= 0) values.add(value);
    }
    return values.size === 1 ? [...values][0] : undefined;
  };
  for (const snapshot of snapshots.slice(0, 92)) {
    if (
      snapshot.redacted !== true ||
      !Array.isArray(snapshot.nodes) ||
      (typeof snapshot.responseStatus === 'number' &&
        snapshot.responseStatus >= 400)
    )
      continue;
    const key = keyFor(snapshot.displayUrl);
    const at = Date.parse(snapshot.capturedAt);
    if (!key || !Number.isFinite(at)) continue;
    const nodes = snapshot.nodes.slice(0, 1_000);
    const observationTruncated =
      snapshot.truncated || nodes.length < snapshot.nodes.length;
    let body = '';
    for (const node of nodes) {
      if (!node || node.visible !== true || node.sensitive === true) continue;
      for (const value of [node.name, node.text]) {
        if (typeof value !== 'string' || body.length >= 12_000) continue;
        body += `${value.slice(0, 12_000 - body.length)}\n`;
      }
    }
    const entryPointsObserved = new Set<
      PlannerPageFact['entryPointsObserved'][number]
    >();
    for (const node of nodes) {
      if (
        !node ||
        node.visible !== true ||
        node.enabled !== true ||
        node.sensitive === true ||
        typeof node.role !== 'string'
      )
        continue;
      const role = node.role.trim().toLowerCase();
      if (!['button', 'link', 'menuitem'].includes(role)) continue;
      const label = safeWriteText(
        `${typeof node.name === 'string' ? node.name.slice(0, 200) : ''} ${typeof node.text === 'string' ? node.text.slice(0, 200) : ''}`,
        200,
      ).toLowerCase();
      if (
        ['button', 'link', 'menuitem'].includes(role) &&
        /(?:^|\b)(?:create|new|add)(?:\b|$)|新增|新建|创建|添加/iu.test(label)
      )
        entryPointsObserved.add('create');
      if (/(导出|下载|export|download)/iu.test(label))
        entryPointsObserved.add('export');
      if (/(导入|上传|import|upload)/iu.test(label))
        entryPointsObserved.add('import');
      if (/(详情|查看|预览|detail|view|preview)/iu.test(label))
        entryPointsObserved.add('detail');
    }
    const previous = pageFacts.get(key);
    if (previous && previous.at >= at) {
      if (now - at <= KNOWN_PAGE_FACTS_TTL_MS)
        previous.entryPointsObserved = [
          ...new Set([...previous.entryPointsObserved, ...entryPointsObserved]),
        ].sort();
      continue;
    }
    const listTotal = numberSet(
      body,
      /(?:共|总计|合计)\s*([\d,]+)\s*(?:条(?:记录|数据)?|项|个)/gu,
    );
    const pageSize =
      numberSet(body, /每页\s*([\d,]+)\s*(?:条|项)/gu) ??
      numberSet(body, /([\d,]+)\s*(?:条|项)\s*\/\s*页/gu);
    const pageCount =
      numberSet(body, /(?:共|总计)\s*([\d,]+)\s*页/gu) ??
      numberSet(body, /\b\d+\s*\/\s*([\d,]+)\s*(?:页|pages?)\b/giu) ??
      (listTotal !== undefined && pageSize
        ? Math.ceil(listTotal / pageSize)
        : undefined);
    pageFacts.set(key, {
      pageKey: key,
      title: safeWriteText(snapshot.title, 80),
      observedAt: snapshot.capturedAt,
      stateVersion: snapshot.stateVersion,
      stale: now - at > KNOWN_PAGE_FACTS_TTL_MS || at > now + 60_000,
      ...(listTotal === undefined ? {} : { listTotal }),
      ...(pageCount === undefined ? {} : { pageCount }),
      ...(pageSize === undefined ? {} : { pageSize }),
      entryPointsObserved:
        now - at <= KNOWN_PAGE_FACTS_TTL_MS
          ? [...entryPointsObserved].sort()
          : [],
      observationTruncated,
      at,
    });
  }
  const facts = [...pageFacts.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, KNOWN_PAGE_FACTS_MAX);
  const recent = cases
    .filter(
      (item) =>
        item.verdict &&
        item.verdict.status === item.outcome &&
        now - Date.parse(item.verdict.createdAt) <= KNOWN_PAGE_FACTS_TTL_MS &&
        Date.parse(item.verdict.createdAt) <= now + 60_000,
    )
    .sort(
      (a, b) =>
        Date.parse(b.verdict!.createdAt) - Date.parse(a.verdict!.createdAt),
    );
  const latestBlocked = new Map<string, CaseRecord>();
  const maxTitles = 3;
  const coverage = new Map<
    string,
    { tested: number; passed: string[]; seen: Set<string> }
  >();
  for (const item of recent) {
    const step = item.definition.outline[0] ?? '';
    const hasEntry = step.startsWith('Navigate ');
    const key = keyFor(hasEntry ? step.slice('Navigate '.length) : fallbackUrl);
    if (!facts.some((fact) => fact.pageKey === key && !fact.stale)) continue;
    if (
      (item.outcome === 'blocked' || item.outcome === 'inconclusive') &&
      !latestBlocked.has(key)
    )
      latestBlocked.set(key, item);
    // A shared fallback URL cannot establish which page the case tested.
    if (!hasEntry) continue;
    let page = coverage.get(key);
    if (!page) {
      page = { tested: 0, passed: [], seen: new Set() };
      coverage.set(key, page);
    }
    page.tested++;
    // Latest result per exact title wins. Never infer operations from keywords.
    const title = item.definition.title.trim();
    if (!title || page.seen.has(title) || page.passed.length >= maxTitles)
      continue;
    page.seen.add(title);
    if (item.outcome === 'passed') {
      const label = safeWriteText(title, 32).trim();
      if (label && !page.passed.includes(label)) page.passed.push(label);
    }
  }
  for (const fact of facts) {
    const item = latestBlocked.get(fact.pageKey);
    if (item?.verdict)
      fact.lastBlocked = {
        title: safeWriteText(item.definition.title, 80),
        reasonCode: item.verdict.reasonCode,
        at: item.verdict.createdAt,
        ...(/(导出|下载|export|download)/iu.test(item.definition.title)
          ? { entryPoint: 'export' as const }
          : /(导入|上传|import|upload)/iu.test(item.definition.title)
            ? { entryPoint: 'import' as const }
            : /(新增|新建|创建|添加|crud|create|new)/iu.test(
                  item.definition.title,
                )
              ? { entryPoint: 'create' as const }
              : {}),
      };
  }
  const output = facts.map(({ at: _at, ...fact }) => fact);
  while (
    output.length &&
    Buffer.byteLength(JSON.stringify(output), 'utf8') >
      KNOWN_PAGE_FACTS_BASE_BYTES
  )
    output.pop();
  // Add counts to all retained pages before spending spare bytes on titles.
  for (const fact of output) {
    const page = coverage.get(fact.pageKey);
    if (page) fact.recentCoverage = { tested: page.tested, passed: [] };
  }
  let remaining =
    KNOWN_PAGE_FACTS_MAX_BYTES - Buffer.byteLength(JSON.stringify(output));
  for (let i = 0; i < maxTitles; i++) {
    for (const fact of output) {
      const title = coverage.get(fact.pageKey)?.passed[i];
      if (!title || !fact.recentCoverage) continue;
      const { passed } = fact.recentCoverage;
      const bytes =
        Buffer.byteLength(JSON.stringify(title)) + (passed.length ? 1 : 0);
      if (bytes > remaining) continue;
      passed.push(title);
      remaining -= bytes;
    }
  }
  return output;
}

export interface SessionContext {
  session: SessionWithTransientReview;
  targetUrl: string;
  sources: SessionSource[];
  observations: Array<
    Pick<
      BrowserSnapshot,
      'snapshotId' | 'displayUrl' | 'title' | 'responseStatus' | 'truncated'
    > & {
      /** Opaque link to a refusal's page, present only for associated pages. */
      pageRef?: string;
      nodes: Array<
        Pick<
          BrowserSnapshot['nodes'][number],
          | 'nodeId'
          | 'role'
          | 'name'
          | 'text'
          | 'href'
          | 'value'
          | 'relatedNodeId'
          | 'placeholder'
          | 'invalid'
          | 'focused'
          | 'selected'
        >
      >;
    }
  >;
  /** Bounded, advisory facts from recent same-project page snapshots. */
  knownPageFacts?: readonly PlannerPageFact[];
  /** Small, owner-checked advisory lane, never an authorization or a write result. */
  explorerWriteRefusals?: readonly ExplorerWriteRefusal[];
  cases: CaseRecord[];
  caseRetries?: CaseRetryState;
  /** Report holds follow own/actual source only. Decision and admission holds
   * may also include exact retest peers, but cannot invalidate old evidence. */
  caseWriteHolds?: Readonly<Record<string, CaseWriteHold>>;
  caseDecisionWriteHolds?: Readonly<Record<string, CaseWriteHold>>;
  retestWriteHolds?: Readonly<Record<string, CaseWriteHold>>;
  retestSourceWriteHolds?: Readonly<Record<string, CaseWriteHold>>;
  retestFindingAliases?: Readonly<Record<string, string>>;
  requestedRetestFindingIds?: readonly string[];
  findings: Finding[];
  /** Unique problems reported by earlier runs of this project, newest first.
   * Loaded only while this run has a finding not yet merged or linked. */
  knownFindings?: Finding[];
  /** Earlier problems now marked fixed (closed in review, or resolved/closed
   * in ZenTao) that this session has not re-checked yet. */
  retestFindings?: RetestTarget[];
  activeTasks: Array<{
    id: string;
    role: JobRow['role'];
    status: JobRow['status'];
    caseId: string | null;
    summary: string;
  }>;
  /** In-flight explorers reserve budget but do not count as explored. */
  pendingExploreTargets: Array<{ url: string; signedOut: boolean }>;
  /** Explore targets this session no longer dispatches (exploreStopLosses). */
  exploreStopLoss?: ExploreStopLoss[];
  concurrency: number;
  remainingCases: number;
  remainingPages: number;
  /** Per-case action cap the planner must fit each case into. */
  maxActionsPerCase?: number;
  actionPolicy: Run['effectiveConfig']['actionPolicy'];
  taskIntent: Run['effectiveConfig']['taskIntent'];
  writeScope: readonly string[];
  assertionCapabilities: {
    structuredOutput: boolean;
    nativeTools: boolean;
    imageInput: boolean;
  };
  /** Run-bound login configuration and this session's self sign-in results.
   * Names and outcome text only: credential values never enter the context. */
  signIn: {
    configured: boolean;
    profileName: string | null;
    sharingPolicy: 'exclusive_run' | 'shared_state' | null;
    succeeded: number;
    failed: number;
    lastFailure: string | null;
    /** Sign-ins that stopped for something other than the account (the
     * browser could not start, the credential breaker is open, the login
     * page was unreachable), provider failures and contention excluded.
     * Never a reason to ask for the account; failed alone is. */
    blockedNonCredential: number;
    breakerOpen: boolean;
    lastNonCredentialFailure: {
      reasonCode: string;
      text: string | null;
    } | null;
  };
}

function plannerDisplayUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    // Planner entries are path-scoped; never copy query/fragment values
    // into either form of page evidence.
    return displayUrl(url.toString());
  } catch {
    return '';
  }
}

/** Upper bound of one planner-facing link href. */
export const PLANNER_HREF_LIMIT = 200;
const UUID_SEGMENT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SEGMENT = /^[0-9a-f]{32,}$/i;
const JWT_SEGMENT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

/** A path segment that looks like a secret or opaque token: a UUID, 32+ hex
 * digits, a JWT, or a 20+ character run mixing letters and digits (random
 * base62/base64url). Ordinary slugs such as report-2024-annual are kept. */
export function isTokenLikePathSegment(segment: string): boolean {
  let value = segment;
  try {
    value = decodeURIComponent(segment);
  } catch {
    // Keep the raw segment when its percent-encoding is malformed.
  }
  if (UUID_SEGMENT.test(value) || HEX_SEGMENT.test(value)) return true;
  if (JWT_SEGMENT.test(value)) return true;
  return value
    .split(/[-_.~]/)
    .some(
      (part) =>
        part.length >= 20 &&
        /^[A-Za-z0-9+/=]+$/.test(part) &&
        /[0-9]/.test(part) &&
        /[A-Za-z]/.test(part),
    );
}

/** The planner's view of a same-origin link: path only (no credentials,
 * query or fragment), token-like path segments redacted, at most
 * PLANNER_HREF_LIMIT characters. */
export function plannerSameOriginHref(
  rawHref: string | undefined,
  pageDisplayUrl: string,
): string | undefined {
  if (!rawHref || !pageDisplayUrl) return undefined;
  try {
    const pageOrigin = new URL(pageDisplayUrl).origin;
    const target = new URL(rawHref);
    if (
      (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      !pageOrigin ||
      pageOrigin === 'null' ||
      target.origin !== pageOrigin
    )
      return undefined;
    const shown = plannerDisplayUrl(target.toString());
    if (!shown) return undefined;
    const url = new URL(shown);
    const segments = url.pathname.split('/');
    if (segments.some(isTokenLikePathSegment))
      url.pathname = segments
        .map((segment) =>
          isTokenLikePathSegment(segment) ? '[redacted]' : segment,
        )
        .join('/');
    return url.toString().slice(0, PLANNER_HREF_LIMIT) || undefined;
  } catch {
    return undefined;
  }
}

export function summarizeExplorerObjective(
  objective: string,
  recentUserMessages: readonly string[] = [],
): string | null {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of [objective, ...recentUserMessages]) {
    const scrubbed = safeWriteText(raw, 500).replace(/\s+/gu, ' ').trim();
    if (!scrubbed) continue;
    const key = scrubbed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(scrubbed);
  }
  if (!parts.length) return null;
  return safeWriteText(parts.join('；'), 500) || null;
}

/** One scrubbed projection feeds both the observation and its source text.
 * Use snapshot-local ordinals, not raw DOM IDs or the filtered list index. */
function plannerObservation(
  snapshot: BrowserSnapshot,
  pageRef: string | undefined,
): SessionContext['observations'][number] {
  const pageDisplayUrl = plannerDisplayUrl(snapshot.displayUrl);
  const keyFor = (frame: string, id: string) => JSON.stringify([frame, id]);
  const relations = new Map<string, string | null>();
  const ranked = snapshot.nodes.map((node, index) => {
    const nodeRef = explorerWriteControlRef(index + 1);
    const key = keyFor(node.frameId, node.nodeId);
    relations.set(key, node.visible && !relations.has(key) ? nodeRef : null);
    return { ...node, nodeRef };
  });
  return {
    snapshotId: snapshot.snapshotId,
    displayUrl: pageDisplayUrl,
    ...(pageRef ? { pageRef } : {}),
    title: safeWriteText(snapshot.title, 500),
    responseStatus: snapshot.responseStatus,
    truncated: snapshot.truncated,
    nodes: planningNodes(
      ranked.filter((n) => n.visible),
      60,
    ).map((n) => {
      const relatedNodeId = n.relatedNodeId
        ? relations.get(keyFor(n.frameId, n.relatedNodeId))
        : undefined;
      const href = !n.sensitive
        ? plannerSameOriginHref(n.href, pageDisplayUrl)
        : undefined;
      return {
        nodeId: n.nodeRef,
        role: safeWriteText(n.role, 120),
        name: safeWriteText(n.name, 160),
        text: safeWriteText(n.text, 240),
        ...(href ? { href } : {}),
        ...(n.value !== undefined
          ? {
              value:
                n.sensitive && n.value
                  ? '[redacted]'
                  : safeWriteText(n.value, 120),
            }
          : {}),
        ...(relatedNodeId ? { relatedNodeId } : {}),
        ...(n.placeholder
          ? { placeholder: safeWriteText(n.placeholder, 120) }
          : {}),
        ...(n.invalid ? { invalid: true } : {}),
        ...(n.focused ? { focused: true } : {}),
        ...(n.selected ? { selected: true } : {}),
      };
    }),
  };
}

/** A task's sign-in report in words, without exposing credentials. */
export function loginReportText(report: {
  reasonCode: string | null;
  detail: string | null;
}): string {
  if (report.detail) return clean(report.detail).slice(0, 300);
  const code = report.reasonCode ?? 'AUTH_FAILED';
  if (code === 'MODEL_TIMEOUT') return '登录代理调用模型超时，没能完成登录。';
  if (code.startsWith('MODEL_') || code === 'RATE_LIMITED')
    return `登录代理调用模型失败（${code}），没能完成登录。`;
  if (code === 'AGENT_STEP_LIMIT') return '登录代理在步数上限内没能完成登录。';
  if (code === 'OTP_UNAVAILABLE') return '需要验证码，但没有拿到。';
  if (code === 'AUTH_INTERRUPTED') return '登录过程被中断。';
  if (code === 'POLICY_DENIED')
    return '登录时页面发出的请求被网络策略拦截（超出登录配置声明的登录页/认证域名），没能完成登录。';
  if (code === 'BROWSER_UNAVAILABLE')
    return '登录页或认证服务连接失败（超时或不可达），没能完成登录。';
  if (code === 'TARGET_NOT_ALLOWED')
    return '登录地址或跳转目标不在登录配置声明的域名范围内，没能完成登录。';
  return `登录没有完成（${code}）。`;
}

type ControlSnapshotNode = {
  role?: unknown;
  name?: unknown;
  text?: unknown;
  href?: unknown;
  placeholder?: unknown;
  inputType?: unknown;
  visible?: unknown;
  enabled?: unknown;
  sensitive?: unknown;
};

type ControlSnapshot = {
  displayUrl?: unknown;
  title?: unknown;
  responseStatus?: unknown;
  redacted?: unknown;
  nodes?: unknown;
};

interface ExploredPageControlSummary {
  exploredPageCount: number;
  testablePageCount: number;
  hasTestableControls: boolean;
  pages: ZeroCaseFinishReviewPage[];
  omittedPages: number;
}

function isReachableSnapshotStatus(status: unknown): boolean {
  return (
    status === null ||
    status === undefined ||
    (typeof status === 'number' && Number.isFinite(status) && status < 400)
  );
}

function addDistinctControlSample(target: string[], item: string): void {
  if (!target.includes(item)) target.push(item);
}

function collectExploredPageControls(
  snapshots: readonly ControlSnapshot[],
  exploredUrls: readonly string[],
): ExploredPageControlSummary {
  const reachable: Array<{
    pageUrl: string;
    title: string;
    nodes: readonly ControlSnapshotNode[];
    order: number;
  }> = [];
  const exploredUrlSet = new Set(
    exploredUrls.map(plannerDisplayUrl).filter(Boolean),
  );
  snapshots.forEach((snapshot, index) => {
    if (
      !snapshot ||
      typeof snapshot !== 'object' ||
      snapshot.redacted === false ||
      typeof snapshot.displayUrl !== 'string' ||
      !Array.isArray(snapshot.nodes) ||
      !isReachableSnapshotStatus(snapshot.responseStatus)
    )
      return;
    const pageUrl = plannerDisplayUrl(snapshot.displayUrl);
    if (!pageUrl) return;
    exploredUrlSet.add(pageUrl);
    reachable.push({
      pageUrl,
      title:
        typeof snapshot.title === 'string'
          ? safeWriteText(clean(snapshot.title), 48)
              .replace(/\s+/gu, ' ')
              .trim()
          : '',
      nodes: snapshot.nodes as readonly ControlSnapshotNode[],
      order: index,
    });
  });

  type PageAggregate = ZeroCaseFinishReviewPage & {
    hasInteractiveNav: boolean;
    order: number;
  };
  const byUrl = new Map<string, PageAggregate>();
  for (const entry of reachable) {
    let inputs = 0;
    let buttons = 0;
    let navControls = 0;
    let hasInteractiveNav = false;
    const inputSamples: string[] = [];
    const buttonSamples: string[] = [];
    const navSamples: string[] = [];

    for (const node of entry.nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.visible === false || node.enabled === false) continue;
      const role =
        typeof node.role === 'string' ? node.role.trim().toLowerCase() : '';
      const inputType =
        typeof node.inputType === 'string'
          ? node.inputType.trim().toLowerCase()
          : '';
      const sensitive = node.sensitive === true;
      const nameText = typeof node.name === 'string' ? node.name.trim() : '';
      const placeholderText =
        typeof node.placeholder === 'string' ? node.placeholder.trim() : '';
      const bodyText = typeof node.text === 'string' ? node.text.trim() : '';
      const rawLabel = sensitive
        ? nameText || placeholderText || '敏感输入框'
        : nameText || placeholderText || bodyText;
      const cleanedLabel = safeWriteText(clean(rawLabel), 32)
        .replace(/\s+/gu, ' ')
        .trim();

      const isButton =
        REVIEW_BUTTON_ROLES.has(role) ||
        REVIEW_BUTTON_INPUT_TYPES.has(inputType);
      const isInput =
        !isButton &&
        (REVIEW_INPUT_ROLES.has(role) ||
          (inputType.length > 0 && !REVIEW_NON_INPUT_TYPES.has(inputType)));

      if (isButton) {
        buttons += 1;
        addDistinctControlSample(
          buttonSamples,
          `按钮:${cleanedLabel || '按钮'}`,
        );
        continue;
      }
      if (isInput) {
        inputs += 1;
        const prefix = role === 'form' ? '表单' : '输入';
        const fallback = role === 'form' ? '表单' : '输入项';
        addDistinctControlSample(
          inputSamples,
          `${prefix}:${cleanedLabel || fallback}`,
        );
        continue;
      }
      if (role === 'tab' || role === 'menuitem') {
        navControls += 1;
        hasInteractiveNav = true;
        const prefix = role === 'tab' ? '标签' : '菜单';
        const fallback = role === 'tab' ? '标签页' : '菜单项';
        addDistinctControlSample(
          navSamples,
          `${prefix}:${cleanedLabel || fallback}`,
        );
        continue;
      }
      if (role === 'link' && !sensitive && typeof node.href === 'string') {
        const sameOriginHref = plannerSameOriginHref(node.href, entry.pageUrl);
        if (sameOriginHref) {
          navControls += 1;
          if (
            sameOriginHref !== entry.pageUrl &&
            !exploredUrlSet.has(sameOriginHref)
          )
            hasInteractiveNav = true;
          addDistinctControlSample(
            navSamples,
            `链接:${cleanedLabel || '页面链接'}`,
          );
        }
      }
    }

    const interleavedFormSamples: string[] = [];
    const maxFormPairs = Math.max(inputSamples.length, buttonSamples.length);
    for (let index = 0; index < maxFormPairs; index += 1) {
      if (index < inputSamples.length)
        interleavedFormSamples.push(inputSamples[index]!);
      if (index < buttonSamples.length)
        interleavedFormSamples.push(buttonSamples[index]!);
    }
    const sampleControls = [...interleavedFormSamples, ...navSamples].slice(
      0,
      6,
    );
    const candidate: PageAggregate = {
      url: entry.pageUrl.slice(0, 160),
      title: entry.title,
      inputs,
      buttons,
      navControls,
      sampleControls,
      hasInteractiveNav,
      order: entry.order,
    };
    const existing = byUrl.get(entry.pageUrl);
    if (!existing) {
      byUrl.set(entry.pageUrl, candidate);
    } else {
      const existingActionable = existing.inputs + existing.buttons;
      const candidateActionable = candidate.inputs + candidate.buttons;
      const takeCandidate =
        candidateActionable > existingActionable ||
        (candidateActionable === existingActionable &&
          candidate.navControls > existing.navControls);
      const mergedNav =
        existing.hasInteractiveNav || candidate.hasInteractiveNav;
      byUrl.set(
        entry.pageUrl,
        takeCandidate
          ? { ...candidate, hasInteractiveNav: mergedNav }
          : { ...existing, hasInteractiveNav: mergedNav },
      );
    }
  }

  const allPages = [...byUrl.values()].sort((a, b) => {
    const aHasFormOrButton = a.inputs + a.buttons > 0 ? 1 : 0;
    const bHasFormOrButton = b.inputs + b.buttons > 0 ? 1 : 0;
    if (bHasFormOrButton !== aHasFormOrButton)
      return bHasFormOrButton - aHasFormOrButton;
    const actionableDiff = b.inputs + b.buttons - (a.inputs + a.buttons);
    if (actionableDiff !== 0) return actionableDiff;
    if (b.navControls !== a.navControls) return b.navControls - a.navControls;
    return a.order - b.order;
  });
  const testablePageCount = allPages.filter(
    (page) => page.inputs > 0 || page.buttons > 0 || page.hasInteractiveNav,
  ).length;
  const hasTestableControls = testablePageCount > 0;
  const kept = allPages
    .slice(0, MAX_ZERO_CASE_REVIEW_PAGES)
    .map(({ hasInteractiveNav: _nav, order: _order, ...page }) => page);
  return {
    exploredPageCount: allPages.length,
    testablePageCount,
    hasTestableControls,
    pages: kept,
    omittedPages: Math.max(0, allPages.length - kept.length),
  };
}

function buildZeroCaseFinishReview(
  summary: ExploredPageControlSummary,
): ZeroCaseFinishReview {
  const instruction =
    `上一轮 action=finish，但本会话尚无用例（cases=0），探索已到达 ${summary.exploredPageCount} 个可达页面（其中 ${summary.testablePageCount} 个含表单/按钮/输入或可交互导航控件，见 pages）。` +
    '请结合目标与已冻结的 actionPolicy/writeScope 逐页复核（探索期 BUSINESS_WRITE_REQUIRES_CASE 是因未绑定用例而非缺少 writeScope；signIn.failed=0 时勿误判需登录）：' +
    '有可测项请用 action=dispatch 派发 cases，确无可测项再 action=finish 并在 rationale 与 coverageGaps 写清理由（第二次将直接放行收尾）。';
  const makeReview = (
    pages: ZeroCaseFinishReviewPage[],
    sampleLimit: number,
  ): ZeroCaseFinishReview => {
    const omitted = Math.max(0, summary.exploredPageCount - pages.length);
    return {
      exploredPageCount: summary.exploredPageCount,
      ...(omitted > 0 ? { omittedPages: omitted } : {}),
      pages: pages.map((page) => ({
        ...page,
        sampleControls: page.sampleControls.slice(0, sampleLimit),
      })),
      instruction,
    };
  };
  for (const sampleLimit of [6, 3, 2, 1, 0]) {
    const review = makeReview(summary.pages, sampleLimit);
    if (
      Buffer.byteLength(JSON.stringify(review), 'utf8') <=
      MAX_ZERO_CASE_REVIEW_BYTES
    )
      return review;
  }
  for (let count = summary.pages.length - 1; count >= 1; count -= 1) {
    const review = makeReview(summary.pages.slice(0, count), 0);
    if (
      Buffer.byteLength(JSON.stringify(review), 'utf8') <=
      MAX_ZERO_CASE_REVIEW_BYTES
    )
      return review;
  }
  return makeReview(summary.pages.slice(0, 1), 0);
}

/** Did this session already ask the user a question (a planner
 * clarification)? The user's answer, not a platform re-check, then decides
 * whether a zero-case session may stop. */
async function sessionAskedUser(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'id'>,
): Promise<boolean> {
  return Boolean(
    (
      await client.query(
        "SELECT 1 FROM input_requests WHERE project_id=$1 AND run_id=$2 AND document->>'kind'='clarification' LIMIT 1",
        [run.projectId, run.id],
      )
    ).rowCount,
  );
}

async function readExploredPageControlSummary(
  client: PoolClient,
  run: Run,
  session: Pick<SessionReport, 'exploredUrls' | 'signedOutExploredUrls'>,
  fallbackObservations: SessionContext['observations'],
  hasSignInOnlyExplorers?: boolean,
): Promise<ExploredPageControlSummary> {
  const exploredUrls = [
    ...(session.exploredUrls ?? []),
    ...(session.signedOutExploredUrls ?? []),
  ];
  const rows = (
    await client.query<{ document?: unknown; reachable?: boolean | null }>(
      `SELECT p.document,
              (p.auth_session_id IS NULL
               AND (p.document->>'redacted')::boolean IS TRUE
               AND (p.document->>'responseStatus' IS NULL
                    OR (p.document->>'responseStatus')::integer < 400)) AS reachable
       FROM page_snapshots p
       JOIN jobs j ON j.project_id=p.project_id AND j.run_id=p.run_id AND j.id=p.task_id
       WHERE p.project_id=$1 AND p.run_id=$2 AND j.role='explorer'
       ORDER BY (p.auth_session_id IS NULL) DESC, p.document->>'capturedAt' DESC, p.id DESC
       LIMIT 120`,
      [run.projectId, run.id],
    )
  ).rows;
  const snapshotRows = rows.filter(
    (row) =>
      row &&
      typeof row.document === 'object' &&
      row.document !== null &&
      Array.isArray((row.document as ControlSnapshot).nodes),
  );
  if (snapshotRows.length > 0) {
    const reachableDocs = snapshotRows
      .filter((row) => row.reachable !== false)
      .map((row) => row.document as ControlSnapshot);
    return collectExploredPageControls(reachableDocs, exploredUrls);
  }
  if (fallbackObservations.length > 0) {
    let signInOnly = hasSignInOnlyExplorers;
    if (signInOnly === undefined) {
      const explorerJobs = (
        await client.query<JobRow>(
          "SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 AND role='explorer' ORDER BY finished_at DESC NULLS LAST,id",
          [run.projectId, run.id],
        )
      ).rows;
      const hasCompletedExplorers = explorerJobs.some(
        (job) => !['queued', 'running', 'waiting'].includes(job.status),
      );
      if (hasCompletedExplorers) {
        const observed = await observedExplorationUrls(
          client,
          run,
          explorerJobs,
        );
        signInOnly = observed.byTask.size === 0;
      } else {
        signInOnly = false;
      }
    }
    if (!signInOnly)
      return collectExploredPageControls(fallbackObservations, exploredUrls);
  }
  return {
    exploredPageCount: 0,
    testablePageCount: 0,
    hasTestableControls: false,
    pages: [],
    omittedPages: 0,
  };
}

/** Did any explorer page of this run, other than the platform's sign-in
 * steps, answer below 400 (or without a status, e.g. a route change)? An
 * entry that only answered 4xx/5xx is not a reached page. Without an answer
 * from the database the page counts as reached. */
export async function explorerReachedPage(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'id'>,
): Promise<boolean> {
  const reached = (
    await client.query<{ reached: boolean | null }>(
      `SELECT EXISTS (
         SELECT 1 FROM page_snapshots p
         JOIN jobs j ON j.project_id=p.project_id AND j.run_id=p.run_id AND j.id=p.task_id
         WHERE p.project_id=$1 AND p.run_id=$2 AND j.role='explorer'
           AND p.auth_session_id IS NULL
           AND (p.document->>'redacted')::boolean IS TRUE
           AND (p.document->>'responseStatus' IS NULL
                OR (p.document->>'responseStatus')::integer < 400)
       ) AS reached`,
      [run.projectId, run.id],
    )
  ).rows[0]?.reached;
  return reached !== false;
}

/** Model proposes work; transactions own IDs, quotas, source checks and dispatch. */
export class SessionAgent {
  constructor(private coordinator: Coordinator) {}
  async initialize(client: PoolClient, run: Run, brief: string): Promise<void> {
    const document = parseContract('SessionReport', {
      objective: safeWriteText(brief, 4000),
      round: 0,
      status: 'planning',
      plan: '',
      caseIds: [],
      exploredUrls: [],
      coverageGaps: [],
      summary: '',
      history: [],
    });
    await client.query(
      'INSERT INTO run_sessions(project_id,run_id,document) VALUES($1,$2,$3)',
      [run.projectId, run.id, document],
    );
    await appendEvent(
      client,
      run.projectId,
      run.id,
      'session.updated',
      document,
    );
  }
  async read(client: PoolClient, run: Run): Promise<SessionReport | null> {
    const row = (
      await client.query<{ document: unknown }>(
        'SELECT document FROM run_sessions WHERE project_id=$1 AND run_id=$2',
        [run.projectId, run.id],
      )
    ).rows[0];
    return row ? parseContract('SessionReport', row.document) : null;
  }
  async explorerObjective(
    client: PoolClient,
    run: Run,
  ): Promise<string | null> {
    const session = await this.read(client, run);
    if (!session) return null;
    const messages = (
      await client.query<{ redacted_text?: string }>(
        'SELECT redacted_text FROM run_messages WHERE project_id=$1 AND run_id=$2 AND actor_id IS NOT NULL AND context_version<=$3 ORDER BY created_at DESC LIMIT 3',
        [run.projectId, run.id, run.contextVersion],
      )
    ).rows
      .map((row) =>
        typeof row.redacted_text === 'string' ? row.redacted_text : '',
      )
      .filter(Boolean)
      .reverse();
    return summarizeExplorerObjective(session.objective, messages);
  }
  async write(
    client: PoolClient,
    run: Run,
    document: SessionReport,
  ): Promise<void> {
    // Old task results stored raw labels disguised as gaps. Do not publish
    // them again after upgrade; only the typed, bounded planner lane remains.
    const persisted = stripTransientSessionFields(document);
    const checked = parseContract('SessionReport', {
      ...persisted,
      coverageGaps: persisted.coverageGaps.filter(
        (gap) => !isLegacyExploreWriteNote(gap),
      ),
    });
    await client.query(
      'UPDATE run_sessions SET document=$3 WHERE project_id=$1 AND run_id=$2',
      [run.projectId, run.id, checked],
    );
    // The persisted history can keep a valid earlier decision under a
    // transient hold. Notify live consumers with its current projection,
    // not the raw conclusive history while the write remains unresolved.
    const decidedRetests = (checked.retests ?? []).flatMap((retest) =>
      retest.caseId && ['fixed', 'recurred'].includes(retest.outcome)
        ? [retest.caseId]
        : [],
    );
    const holds = await readCaseWriteHolds(
      client,
      run,
      decidedRetests,
      'report',
    );
    const current = holds.size
      ? {
          ...checked,
          retests: checked.retests!.map((retest) =>
            maskHeldRetest(
              retest,
              retest.caseId
                ? holds.get(retest.caseId.toLowerCase())
                : undefined,
            ),
          ),
        }
      : checked;
    await appendEvent(
      client,
      run.projectId,
      run.id,
      'session.updated',
      current,
    );
  }
  async context(client: PoolClient, run: Run): Promise<SessionContext | null> {
    let session = await this.read(client, run);
    if (!session) return null;
    const explorerJobs = (
      await client.query<JobRow>(
        "SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 AND role='explorer' ORDER BY finished_at DESC NULLS LAST,id",
        [run.projectId, run.id],
      )
    ).rows;
    const explorerWriteRefusals = await readOwnedExploreWriteRefusals(
      client,
      run,
      explorerJobs,
    );
    const refusalPages = new Set(
      explorerWriteRefusals.map(({ pageRef }) => pageRef),
    );
    const observed = await observedExplorationUrls(client, run, explorerJobs);
    session = reconcileExploredUrls(session, observed);
    const sources: SessionSource[] = session.objective.trim()
      ? [
          {
            kind: 'user_spec',
            ref: `brief:${hashPayload(session.objective)}`,
            text: safeWriteText(session.objective, 4000),
          },
        ]
      : [];
    const messages = (
      await client.query<{ id: string; redacted_text: string }>(
        'SELECT id,redacted_text FROM run_messages WHERE project_id=$1 AND run_id=$2 AND actor_id IS NOT NULL AND context_version<=$3 ORDER BY created_at DESC LIMIT 5',
        [run.projectId, run.id, run.contextVersion],
      )
    ).rows;
    for (const message of messages)
      sources.push({
        kind: 'user_spec',
        ref: `message:${message.id}`,
        text: safeWriteText(message.redacted_text, 4000),
      });
    const knowledge = (
      await client.query<{
        id: string;
        document: { text?: string; sourceRef?: string };
      }>(
        'SELECT v.id,v.document FROM run_knowledge_bindings b JOIN knowledge_versions v ON v.id=b.knowledge_version_id AND v.project_id=b.project_id WHERE b.project_id=$1 AND b.run_id=$2',
        [run.projectId, run.id],
      )
    ).rows;
    for (const row of knowledge)
      if (row.document.text)
        sources.push({
          kind: 'project_knowledge',
          ref: `knowledge:${row.id}`,
          text: safeWriteText(row.document.text, 4000),
        });
    const snapshots = (
      await client.query<{
        document: BrowserSnapshot;
        auth_session_id: string | null;
      }>(
        `SELECT document,auth_session_id FROM page_snapshots WHERE project_id=$1 AND run_id=$2 ORDER BY document->>'capturedAt' DESC,id LIMIT 12`,
        [run.projectId, run.id],
      )
    ).rows;
    const observations: SessionContext['observations'] = [];
    const urls = new Set<string>();
    for (const { document: snapshot } of snapshots) {
      const candidatePage = refusalPages.size
        ? explorerWritePageRef(snapshot)
        : undefined;
      const pageRef =
        candidatePage && refusalPages.has(candidatePage)
          ? candidatePage
          : undefined;
      // URL-only dedup must not substitute a different tab for a refused
      // activation. Keep the newest observation for its actual page when
      // that observation is already among the bounded recent snapshots.
      const identity = pageRef ?? snapshot.displayUrl;
      if (urls.has(identity)) continue;
      urls.add(identity);
      const observed = plannerObservation(snapshot, pageRef);
      observations.push(observed);
      sources.push({
        kind: 'inferred',
        ref: `observation:${snapshot.snapshotId}`,
        text: JSON.stringify(observed),
      });
    }
    const cases = await readSessionCases(client, run);
    const previousPageHistory = await readPreviousPageHistory(client, run);
    const knownPageFacts = buildKnownPageFacts(
      [
        ...snapshots
          .filter((row) => row.auth_session_id == null)
          .map(({ document }) => document),
        ...previousPageHistory.snapshots,
      ],
      [...cases, ...previousPageHistory.cases],
      run.effectiveConfig.allowedOrigins,
      run.targetUrl,
    );
    session = await bindLegacyRetestVerdicts(client, run, session, cases);
    const findings = await readSessionFindings(client, run);
    // Earlier runs' unique problems, so a finding seen again is linked instead
    // of being reviewed again every release. Nothing to compare while every
    // finding of this run is already merged or linked.
    const unlinked = findings.some(
      (finding) =>
        finding.triageDisposition !== 'duplicate' &&
        !finding.duplicateOf &&
        !finding.knownFindingId &&
        !finding.recurrenceOf,
    );
    const knownFindings = unlinked
      ? (
          await client.query<{ document: unknown }>(
            `SELECT f.document FROM findings f
             JOIN runs r ON r.project_id=f.project_id AND r.id=f.run_id
             WHERE f.project_id=$1 AND f.run_id<>$2
               AND COALESCE(f.document->>'triageDisposition','open')<>'duplicate'
               AND f.document->>'duplicateOf' IS NULL
               AND f.document->>'knownFindingId' IS NULL
             ORDER BY r.created_at DESC,f.id LIMIT $3`,
            [run.projectId, run.id, KNOWN_FINDING_LIMIT],
          )
        ).rows.map((row) => parseContract('Finding', row.document))
      : [];
    // Resolve old same-run aliases to the kept Finding both for frozen
    // requested IDs and for cases already claimed by this session. Historical
    // links (knownFindingId/recurrenceOf) are not treated as aliases.
    const requested = run.effectiveConfig.retestFindingIds ?? [];
    const linkedFindingIds = cases.flatMap(({ definition: { retestOf } }) =>
      retestOf ? [retestOf.toLowerCase()] : [],
    );
    const aliases = await findingAliases(client, run, [
      ...requested,
      ...(session.retests ?? []).map(({ findingId }) => findingId),
      ...linkedFindingIds,
      ...(session.writeWait?.findingIds ?? []),
    ]);
    const canonical = (id: string) => canonicalFindingId(id, aliases);
    // Earlier problems marked fixed since, not yet re-checked by this session,
    // not verified (or seen back) by another one, and not already recurred.
    // Existing raw cross-run facts still exclude recommendations; we do not
    // rescan/project historical reports here. Admission rechecks actual holds.
    const claimed = retestClaims(session, aliases);
    // A retest session re-checks only the problems it was started for, in
    // whatever state they are.
    const requestedIds = [...new Set(requested.map(canonical))];
    // The report keeps 50 retests; past that, claims would be forgotten and
    // problems re-checked again, so stop offering new ones.
    const retestCount = session.retests?.length ?? 0;
    const retestRoom = retestCount < 50;
    const retestFindings: RetestTarget[] = !retestRoom
      ? []
      : (requestedIds.length
          ? await readRetestTargets(client, run, requestedIds)
          : (
              await client.query<{
                document: unknown;
                first_case: unknown;
              }>(
                `SELECT f.document, c.document AS first_case FROM findings f
             JOIN runs r ON r.project_id=f.project_id AND r.id=f.run_id
             LEFT JOIN run_cases c ON c.project_id=f.project_id
               AND c.id::text=f.document->'caseIds'->>0
             WHERE f.project_id=$1 AND f.run_id<>$2
               AND COALESCE(f.document->>'triageDisposition','open')<>'duplicate'
               AND f.document->>'duplicateOf' IS NULL
               AND (f.document->>'triageDisposition'='closed'
                 OR (f.document->'externalIssue'->>'status' IN ('resolved','closed')
                   AND f.document->'externalIssue'->>'resolution'='fixed'))
               AND NOT EXISTS (SELECT 1 FROM findings g WHERE g.project_id=f.project_id
                 AND g.document->>'recurrenceOf'=f.id::text)
               AND NOT EXISTS (SELECT 1 FROM run_sessions s WHERE s.project_id=f.project_id
                 AND s.run_id<>$2 AND run_visible(s.project_id,s.run_id) AND (
                   s.document->'retests' @> jsonb_build_array(jsonb_build_object('findingId',f.id::text,'outcome','fixed'))
                   OR s.document->'retests' @> jsonb_build_array(jsonb_build_object('findingId',f.id::text,'outcome','recurred'))))
             ORDER BY r.created_at DESC,f.id LIMIT $3`,
                [run.projectId, run.id, RETEST_LIMIT + claimed.size],
              )
            ).rows.map((row) => retestTarget(run, row, false))
        )
          .filter((target) => !claimed.has(target.finding.id))
          .slice(0, Math.max(0, Math.min(RETEST_LIMIT, 50 - retestCount)));
    const mayWrite = run.effectiveConfig.actionPolicy === 'approved_workflows';
    const linkedCases = cases.filter((c) => c.definition.retestOf);
    const caseWriteHolds = await readCaseWriteHolds(
      client,
      run,
      (mayWrite ? cases : linkedCases).map(({ definition }) => definition.id),
      'report',
    );
    const caseDecisionWriteHolds = await readCaseWriteHolds(
      client,
      run,
      linkedCases.map(({ definition }) => definition.id),
      'decision',
    );
    const retestIds = [
      ...new Set([
        ...requestedIds,
        ...(mayWrite ? retestFindings.map((target) => target.finding.id) : []),
        ...linkedFindingIds,
        ...linkedFindingIds.map(canonical),
        ...(session.writeWait?.findingIds ?? []),
      ]),
    ];
    const retestWriteHolds = await readFindingWriteHolds(
      client,
      run,
      retestIds,
      'decision',
    );
    const retestSourceWriteHolds = await readFindingSourceWriteHolds(
      client,
      run,
      linkedFindingIds,
    );
    const activeJobRows = (
      await client.query<JobRow>(
        "SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 AND role IN ('explorer','executor','reproducer') AND status IN ('queued','running','waiting') ORDER BY available_at,id",
        [run.projectId, run.id],
      )
    ).rows;
    const activeTasks = activeJobRows.map((job) => ({
      id: job.id,
      role: job.role,
      status: job.status,
      caseId: job.case_id,
      summary: clean(job.document.summary).slice(0, 200),
    }));
    const pendingExploreTargets = activeJobRows.flatMap((job) => {
      const url = job.result?.['entryUrl'];
      return job.role === 'explorer' &&
        job.document.summary === 'explore' &&
        typeof url === 'string'
        ? [{ url, signedOut: job.result?.['signedOut'] === true }]
        : [];
    });
    const exploredIn = new Set(session.exploredUrls.map(displayUrl));
    const exploredOut = new Set(
      (session.signedOutExploredUrls ?? []).map(displayUrl),
    );
    const pendingExploreKeys = new Set<string>();
    for (const target of pendingExploreTargets) {
      try {
        const url = displayUrl(target.url);
        if (!(target.signedOut ? exploredOut : exploredIn).has(url))
          pendingExploreKeys.add(`${target.signedOut ? 'out' : 'in'}:${url}`);
      } catch {
        // Invalid task input does not consume a page slot.
      }
    }
    const binding = run.effectiveConfig.models.assertion;
    const profile = (
      await client.query<{ document: unknown }>(
        'SELECT document FROM model_profile_versions WHERE profile_id=$1 AND version=$2',
        [binding.profileId, binding.version],
      )
    ).rows[0];
    const assertionCapabilities = profile
      ? parseContract('ModelProfile', profile.document).capabilities
      : { structuredOutput: false, nativeTools: false, imageInput: false };
    // The run's frozen login profile, if it is still usable. Only the display
    // name and sharing policy are read; secrets live in the write-only vault.
    const signInProfile = (
      await client.query<{
        name: string | null;
        sharing_policy: string | null;
      }>(
        `SELECT v.document->>'name' AS name,
                v.document->>'sharingPolicy' AS sharing_policy
         FROM runs r
         JOIN auth_profiles p ON p.project_id=r.project_id
           AND p.id=r.auth_profile_id AND p.deleted_at IS NULL
           AND NOT p.revoked
         JOIN auth_profile_versions v ON v.project_id=p.project_id
           AND v.auth_profile_id=p.id AND v.version=r.auth_profile_version
         WHERE r.project_id=$1 AND r.id=$2
           AND v.document->>'status'='active'
           AND v.document->>'mode'<>'none'`,
        [run.projectId, run.id],
      )
    ).rows[0];
    const signInSucceeded =
      (
        await client.query<{ succeeded: number }>(
          "SELECT count(*)::integer AS succeeded FROM auth_execution_sessions WHERE project_id=$1 AND run_id=$2 AND purpose='initializer' AND end_reason='signed_in'",
          [run.projectId, run.id],
        )
      ).rows[0]?.succeeded ?? 0;
    const signInFailures = await readSignInFailures(client, run);
    const exploreStopLoss = exploreStopLosses(explorerJobs, observed.byTask);
    const sharingPolicy =
      signInProfile?.sharing_policy === 'exclusive_run' ||
      signInProfile?.sharing_policy === 'shared_state'
        ? signInProfile.sharing_policy
        : null;
    const hasCompletedExplorers = explorerJobs.some(
      (job) => !['queued', 'running', 'waiting'].includes(job.status),
    );
    const hasSignInOnlyExplorers =
      hasCompletedExplorers && observed.byTask.size === 0;
    const isZeroCaseFinishReviewRound =
      run.phase !== 'finalize' &&
      session.status === 'reviewing' &&
      !session.planningStopped &&
      cases.length === 0 &&
      hasPendingZeroCaseFinishReviewNote(session);
    let sessionWithReview: SessionWithTransientReview = session;
    if (isZeroCaseFinishReviewRound) {
      const controlSummary = await readExploredPageControlSummary(
        client,
        run,
        session,
        observations,
        hasSignInOnlyExplorers,
      );
      if (controlSummary.exploredPageCount > 0) {
        sessionWithReview = {
          ...session,
          zeroCaseFinishReview: buildZeroCaseFinishReview(controlSummary),
        };
      }
    }
    return {
      session: sessionWithReview,
      targetUrl: run.targetUrl,
      sources,
      observations,
      ...(explorerWriteRefusals.length ? { explorerWriteRefusals } : {}),
      cases,
      ...(knownPageFacts.length ? { knownPageFacts } : {}),
      caseRetries: await readCaseRetries(client, run),
      ...(caseWriteHolds.size
        ? { caseWriteHolds: Object.fromEntries(caseWriteHolds) }
        : {}),
      ...(caseDecisionWriteHolds.size
        ? { caseDecisionWriteHolds: Object.fromEntries(caseDecisionWriteHolds) }
        : {}),
      ...(retestWriteHolds.size
        ? { retestWriteHolds: Object.fromEntries(retestWriteHolds) }
        : {}),
      ...(retestSourceWriteHolds.size
        ? { retestSourceWriteHolds: Object.fromEntries(retestSourceWriteHolds) }
        : {}),
      ...(Object.keys(aliases).length ? { retestFindingAliases: aliases } : {}),
      ...(requestedIds.length
        ? { requestedRetestFindingIds: requestedIds }
        : {}),
      findings,
      ...(knownFindings.length ? { knownFindings } : {}),
      ...(retestFindings.length ? { retestFindings } : {}),
      activeTasks,
      pendingExploreTargets,
      concurrency: run.effectiveConfig.budget.concurrency,
      remainingCases: Math.max(
        0,
        run.effectiveConfig.budget.maxCases - cases.length,
      ),
      remainingPages: Math.max(
        0,
        run.effectiveConfig.budget.maxPages -
          session.exploredUrls.length -
          (session.signedOutExploredUrls?.length ?? 0) -
          pendingExploreKeys.size,
      ),
      maxActionsPerCase: run.effectiveConfig.budget.maxActionsPerCase,
      actionPolicy: run.effectiveConfig.actionPolicy,
      taskIntent: run.effectiveConfig.taskIntent ?? 'flow',
      writeScope: run.effectiveConfig.writeScope ?? [],
      assertionCapabilities,
      signIn: {
        configured: Boolean(
          run.effectiveConfig.authProfileVersion !== null && signInProfile,
        ),
        profileName: signInProfile?.name
          ? clean(signInProfile.name).slice(0, 120)
          : null,
        sharingPolicy,
        succeeded: signInSucceeded,
        ...signInFailures,
      },
      ...(exploreStopLoss.length ? { exploreStopLoss } : {}),
    };
  }
  async applyPlan(
    client: PoolClient,
    run: Run,
    job: JobRow,
    input: unknown,
    plannerFailureCode?: string,
    plannerFailureHint?: readonly string[],
    plannerProviderStatus?: number,
  ): Promise<void> {
    if (job.role !== 'coordinator' || job.result?.['stage'] !== 'plan')
      throw new StorageError('FORBIDDEN');
    await client.query(
      'SELECT run_id FROM run_sessions WHERE project_id=$1 AND run_id=$2 FOR UPDATE',
      [run.projectId, run.id],
    );
    // Coordinator calls applyPlan under the run lock taken by validateLease.
    // Re-read the ledger here; the planner's earlier Work view may be stale.
    const context = await this.context(client, run);
    if (!context || context.session.round !== job.result['sessionRound'])
      throw new StorageError('VERSION_CONFLICT');
    const incomingZeroCaseFinishReview = context.session.zeroCaseFinishReview;
    context.session = stripTransientSessionFields(context.session);
    const planningOnly = run.effectiveConfig.taskIntent === 'plan';
    const mayWrite = context.actionPolicy === 'approved_workflows';
    let accepted: ReturnType<typeof reviewSessionProposal>;
    let aliases = context.retestFindingAliases ?? {};
    let fallbackToTechnicalSmoke = false;
    /** Set when this round's planner output was not acceptable as a plan. */
    let invalidPlan: PlanFailure | null = null;
    // A hint is only meaningful together with a trusted failure code.
    if (plannerFailureCode === undefined && plannerFailureHint !== undefined)
      throw new StorageError('VALIDATION_ERROR');
    if (
      plannerProviderStatus !== undefined &&
      (plannerFailureCode === undefined ||
        !Number.isInteger(plannerProviderStatus) ||
        plannerProviderStatus < 400 ||
        plannerProviderStatus > 499)
    )
      throw new StorageError('VALIDATION_ERROR');
    if (plannerFailureCode !== undefined) {
      // Failure codes are emitted by the trusted model gateway, not inferred
      // from model text. Provider/network/billing failures must NOT fall back.
      if (
        input !== undefined ||
        !['MODEL_OUTPUT_TRUNCATED', 'VALIDATION_ERROR'].includes(
          plannerFailureCode,
        )
      )
        throw new StorageError('VALIDATION_ERROR');
      if (plannerFailureHint !== undefined)
        invalidPlan = planFailure(
          plannerFailureCode as PlanFailureCode,
          plannerFailureHint,
        );
      else
        invalidPlan = {
          reasonCode: plannerFailureCode as PlanFailureCode,
          schemaErrors: [],
        };
      if (invalidPlan && plannerProviderStatus !== undefined)
        invalidPlan = { ...invalidPlan, providerStatus: plannerProviderStatus };
      // Say what happened: a refused request had no output to be invalid.
      const rejected =
        plannerProviderStatus === undefined
          ? null
          : `模型服务拒绝了规划请求（HTTP ${plannerProviderStatus}），没有得到 AI 规划`;
      // Recover once by exploring the server-authorized entry URL.
      // A repeated planner failure still uses immutable technical smoke.
      const exploreBeforeFallback =
        context.session.round === 1 &&
        context.session.exploredUrls.length === 0 &&
        context.remainingPages > 0 &&
        !planningOnly;
      fallbackToTechnicalSmoke =
        !exploreBeforeFallback &&
        context.cases.length === 0 &&
        context.remainingCases > 0 &&
        !planningOnly;
      accepted = {
        action: 'dispatch',
        rationale: exploreBeforeFallback
          ? rejected
            ? `${rejected}；先只读探索已授权入口，再重新规划。`
            : 'AI 规划输出无效；使用已授权入口的只读探索结果重新规划。'
          : rejected
            ? `${rejected}；本轮没有可执行的规划。`
            : 'AI 规划输出被截断或格式不合法；服务端未采用该输出。',
        cases: [],
        exploreTargets: exploreBeforeFallback ? [run.targetUrl] : [],
        signedOutExploreTargets: [],
        coverageGaps: [
          exploreBeforeFallback
            ? rejected
              ? `${rejected}；仅探索已授权入口，等待下一轮规划。`
              : '首次 AI 规划无效；仅探索已授权入口，等待基于观察的下一轮规划。'
            : rejected
              ? `${rejected}；业务用例未得到确认。`
              : 'AI 规划的结构化输出无效；业务用例未得到确认。',
          ...(fallbackToTechnicalSmoke
            ? ['仅执行服务端固定的入口 HTTP/可见性技术冒烟。']
            : []),
        ],
      };
    } else {
      try {
        // Inspect every explicit ID, including unoffered or claimed ones.
        // An invalid link must not erase a currently known safety relation.
        const { decision } = parseSessionDecision(input);
        const explicitIds = decision.cases.flatMap(({ retestOf }) =>
          retestOf ? [retestOf.toLowerCase()] : [],
        );
        aliases = {
          ...aliases,
          ...(await findingAliases(client, run, explicitIds)),
        };
        const canonical = (id: string) => canonicalFindingId(id, aliases);
        const claimed = retestClaims(context.session, aliases);
        const dedicatedRetestFindingIds =
          mayWrite && run.effectiveConfig.taskIntent === 'reproduce'
            ? (context.requestedRetestFindingIds ?? []).map(canonical)
            : [];
        const needsFallback = decision.cases.some(({ retestOf }) => !retestOf);
        // Exact explicit relationships can suppress a read-only verdict too;
        // absence of a link only falls back to named sources for write admission.
        const holds = !planningOnly
          ? await readFindingWriteHolds(
              client,
              run,
              [
                ...new Set([
                  ...explicitIds.map(canonical),
                  ...(needsFallback ? dedicatedRetestFindingIds : []),
                ]),
              ],
              mayWrite ? 'admission' : 'decision',
            )
          : new Map<string, CaseWriteHold>();
        accepted = reviewSessionProposal(input, {
          ...context,
          retestFindingAliases: aliases,
          retestWriteHolds: Object.fromEntries(holds),
          dedicatedRetestFindingIds,
          targetUrl: run.targetUrl,
          allowedOrigins: run.effectiveConfig.allowedOrigins,
          protectedOrigins: this.coordinator.protectedOrigins,
          existingCases: context.cases.map((c) => c.definition),
          exploredUrls: context.session.exploredUrls,
          signedOutExploredUrls: context.session.signedOutExploredUrls ?? [],
          attachedObservationUrls: observationUrlsInPlanContext(context),
          imageInput: context.assertionCapabilities.imageInput,
          claimedRetests: [...claimed],
        });
      } catch (error) {
        // A model's invalid source attribution or unauthorized proposed case
        // must never become an executable business assertion. Preserve an
        // explicit coverage gap and use only the server-owned technical smoke
        // oracle (with immutable FR-013/016 criteria) on the approved entry.
        const invalidProposal =
          (error instanceof DomainError || error instanceof StorageError) &&
          ['VALIDATION_ERROR', 'TARGET_NOT_ALLOWED'].includes(error.code);
        if (!invalidProposal) throw error;
        invalidPlan = {
          reasonCode: error.code as PlanFailureCode,
          schemaErrors: [],
        };
        fallbackToTechnicalSmoke =
          context.cases.length === 0 &&
          context.remainingCases > 0 &&
          !planningOnly;
        accepted = {
          action: 'dispatch',
          rationale: 'AI 规划不符合源引用或授权约束，已拒绝原方案。',
          cases: [],
          exploreTargets: [],
          signedOutExploreTargets: [],
          coverageGaps: [
            'AI 规划未通过服务端校验；未执行其业务断言。',
            ...(fallbackToTechnicalSmoke
              ? ['仅执行服务端固定的入口 HTTP/可见性技术冒烟。']
              : []),
          ],
        };
      }
    }
    context.session = await recheckExpiredReportWait(
      client,
      run,
      context.session,
    );
    // Only a current, actual issue verdict can establish a recurrence.
    // Earlier findings/attempts stay stored, but a held or timed-out attempt
    // cannot use them to link a new recurrence (even via a model suggestion).
    const assertions = retestAssertions(
      context.session.retests ?? [],
      context.cases,
      context,
    );
    const heldCaseIds = new Set(
      context.cases.flatMap((c) => {
        const { id } = c.definition;
        const assertion = assertions.get(id);
        return context.caseWriteHolds?.[id] ||
          context.caseDecisionWriteHolds?.[id] ||
          assertion?.frozen ||
          writeUncertainVerdict(c)
          ? [id]
          : [];
      }),
    );
    const retestOfCase = new Map(
      context.cases.flatMap((c) => {
        const { id, retestOf } = c.definition;
        return retestOf &&
          c.verdict?.status === 'issue_found' &&
          !heldCaseIds.has(id)
          ? [[id, canonicalFindingId(retestOf, aliases)] as const]
          : [];
      }),
    );
    const localFindings = new Set(context.findings.map((f) => f.id));
    const heldFindings = new Set(
      context.findings
        .filter((f) => f.caseIds.some((id) => heldCaseIds.has(id)))
        .map((f) => f.id),
    );
    const proposedLinks = (accepted.duplicateFindings ?? []).filter(
      (d) => localFindings.has(d.sameAs) || !heldFindings.has(d.findingId),
    );
    const named = new Set(proposedLinks.map((d) => d.findingId));
    const reviewNotes = await mergeSessionFindings(client, run, [
      ...proposedLinks,
      ...retestRecurrenceLinks(context.findings, retestOfCase, named),
    ]);
    const retries = await retrySessionCases(
      client,
      this.coordinator,
      run,
      context.cases,
      accepted.retryCaseIds ?? [],
    );
    const caseIds: string[] = [...retries.caseIds];
    if (fallbackToTechnicalSmoke) {
      const c = smokeCase(run, run.targetUrl);
      await this.coordinator.insertCase(client, c);
      await this.coordinator.enqueue(
        client,
        run,
        'executor',
        'execute',
        `${c.id}:v${c.version}`,
        c.id,
        1,
        { entryUrl: run.targetUrl },
      );
      caseIds.push(c.id);
    }
    const retestsAdded: NonNullable<SessionReport['retests']> = [];
    for (const candidate of accepted.cases) {
      const { entryUrl, ...data } = candidate;
      const definition = parseContract('CaseDefinition', {
        ...data,
        id: randomUUID(),
        projectId: run.projectId,
        runId: run.id,
        version: 1,
        outline: [`Navigate ${entryUrl}`, ...data.outline],
      });
      await this.coordinator.insertCase(client, definition);
      if (!planningOnly)
        await this.coordinator.enqueue(
          client,
          run,
          'executor',
          'execute',
          `${definition.id}:v1`,
          definition.id,
          1,
          { entryUrl },
        );
      caseIds.push(definition.id);
      const target = candidate.retestOf
        ? context.retestFindings?.find(
            (t) =>
              canonicalFindingId(t.finding.id, aliases) === candidate.retestOf,
          )
        : undefined;
      // A plan-only run dispatches nothing, so it re-checks nothing either.
      if (target && definition.retestOf && !planningOnly)
        retestsAdded.push({
          findingId: definition.retestOf,
          title: target.finding.title.slice(0, 200),
          caseId: definition.id,
          outcome: 'pending',
          recurrenceFindingId: null,
        });
    }
    for (const url of planningOnly ? [] : accepted.exploreTargets)
      await this.coordinator.enqueue(
        client,
        run,
        'explorer',
        'explore',
        `session:${context.session.round}:${hashPayload(url)}`,
        null,
        1,
        { entryUrl: url },
      );
    // A signed-out exploration takes no sign-in and no exclusive account.
    for (const url of planningOnly ? [] : accepted.signedOutExploreTargets)
      await this.coordinator.enqueue(
        client,
        run,
        'explorer',
        'explore',
        `session:${context.session.round}:signed-out:${hashPayload(url)}`,
        null,
        1,
        { entryUrl: url, signedOut: true },
      );
    if (
      !planningOnly &&
      caseIds.length &&
      ['explore', 'plan'].includes(run.phase)
    )
      await this.coordinator.change(client, run, 'running', 'execute');
    let wait = context.session.writeWait;
    if (accepted.pendingRetestIds?.length || retries.pendingCaseIds?.length)
      wait = extendWriteWait(
        wait,
        accepted.pendingRetestIds ?? [],
        retries.pendingCaseIds ?? [],
      );
    if (wait) {
      const admitted = new Set(retestsAdded.map((r) => r.findingId));
      wait = {
        ...wait,
        findingIds: wait.findingIds.filter(
          (id) => !admitted.has(canonicalFindingId(id, aliases)),
        ),
        caseIds: wait.caseIds.filter((id) => !retries.caseIds.includes(id)),
      };
    }
    const waiting = waitingForWrites(wait);
    const hasWork =
      caseIds.length > 0 ||
      (!planningOnly &&
        (accepted.exploreTargets.length > 0 ||
          accepted.signedOutExploreTargets.length > 0));
    // A dispatch that sends nothing contradicts itself: the prompt says to
    // finish when there is no new work. A rationale promising wrong-password
    // cases next to an empty cases list ended a session without testing them.
    // Ask once more, saying why; a second empty dispatch in a row stops as
    // before. With tasks still running, their results bring a review anyway.
    // A dispatch left empty only because its explore targets are stopped
    // (exploreStopLosses) in a session with no case and no observation has
    // nothing else to plan from: finish instead of asking again. A confirmed
    // credential refusal keeps the planner's account question available.
    const stopLossFinish =
      !hasWork &&
      !waiting &&
      !invalidPlan &&
      accepted.action === 'dispatch' &&
      !planningOnly &&
      !context.activeTasks?.length &&
      (accepted.stopLossRefused?.length ?? 0) > 0 &&
      context.cases.length === 0 &&
      context.observations.length === 0 &&
      !(
        (context.signIn?.failed ?? 0) > 0 &&
        (context.signIn?.succeeded ?? 0) === 0
      );
    if (
      !hasWork &&
      !waiting &&
      !invalidPlan &&
      !stopLossFinish &&
      accepted.action === 'dispatch' &&
      !planningOnly &&
      !context.activeTasks?.length &&
      (context.remainingCases > 0 || context.remainingPages > 0) &&
      context.session.lastPlanFailure?.reasonCode !== 'EMPTY_DISPATCH'
    )
      invalidPlan = { reasonCode: 'EMPTY_DISPATCH', schemaErrors: [] };
    const invalidPlanStreak = invalidPlan
      ? (context.session.invalidPlanStreak ?? 0) + 1
      : 0;
    const planExhausted =
      invalidPlan !== null && invalidPlanStreak >= INVALID_PLAN_STREAK_LIMIT;
    const persistedSession = stripTransientSessionFields(context.session);
    const exploredCount =
      (persistedSession.exploredUrls?.length ?? 0) +
      (persistedSession.signedOutExploredUrls?.length ?? 0);
    const hadPendingZeroCaseFinishReview =
      hasPendingZeroCaseFinishReviewNote(persistedSession);
    const alreadyReviewedZeroCaseFinish =
      hasZeroCaseFinishReviewOccurred(persistedSession);
    const permissionEnded = endedOnPermissionQuestion([
      ...persistedSession.coverageGaps,
      ...(persistedSession.plannerGaps ?? []),
      ...accepted.coverageGaps,
    ]);
    const exploreOnlySession = isExplicitExploreOnlySession(
      persistedSession.objective,
      context.sources,
    );
    // A retest or reproduction run is scoped to the problems it was started
    // for; a generic "test the explored controls" re-check would widen it.
    const retestOrReproduceRun =
      run.effectiveConfig.taskIntent === 'reproduce' ||
      (run.effectiveConfig.retestFindingIds?.length ?? 0) > 0;
    const isZeroCaseFinishCandidate =
      !hasWork &&
      !waiting &&
      !invalidPlan &&
      accepted.action === 'finish' &&
      !planningOnly &&
      !retestOrReproduceRun &&
      !exploreOnlySession &&
      !permissionEnded &&
      context.cases.length === 0 &&
      !context.activeTasks?.length &&
      exploredCount > 0;
    let zeroCaseFinishReviewTriggered = false;
    let zeroCaseExploredGap: string | null = null;
    if (isZeroCaseFinishCandidate) {
      if (
        !alreadyReviewedZeroCaseFinish &&
        // Asked and answered: keep the pre-review behavior.
        !(await sessionAskedUser(client, run))
      ) {
        const controlSummary = await readExploredPageControlSummary(
          client,
          run,
          persistedSession,
          context.observations,
        );
        if (
          controlSummary.exploredPageCount > 0 &&
          controlSummary.hasTestableControls &&
          context.remainingCases > 0 &&
          persistedSession.round < SESSION_ROUND_LIMIT
        ) {
          zeroCaseFinishReviewTriggered = true;
        } else if (controlSummary.exploredPageCount > 0) {
          zeroCaseExploredGap = formatZeroCaseExploredGap(
            controlSummary.exploredPageCount,
            accepted.rationale,
            controlSummary.hasTestableControls
              ? 'limit_reached'
              : 'no_testable_controls',
          );
        }
      } else if (alreadyReviewedZeroCaseFinish) {
        const reviewedPageCount =
          incomingZeroCaseFinishReview?.exploredPageCount ??
          (
            await readExploredPageControlSummary(
              client,
              run,
              persistedSession,
              context.observations,
            )
          ).exploredPageCount;
        const distinctExploredUrlCount = new Set(
          [
            ...(persistedSession.exploredUrls ?? []),
            ...(persistedSession.signedOutExploredUrls ?? []),
          ]
            .map(plannerDisplayUrl)
            .filter(Boolean),
        ).size;
        const reportedPageCount = reviewedPageCount || distinctExploredUrlCount;
        if (reportedPageCount > 0) {
          zeroCaseExploredGap = formatZeroCaseExploredGap(
            reportedPageCount,
            accepted.rationale,
            'reviewed',
          );
        }
      }
    }
    const baseSessionGaps = persistedSession.coverageGaps.filter((gap) => {
      if (
        hadPendingZeroCaseFinishReview &&
        gap.includes(ZERO_CASE_FINISH_REVIEW_PENDING_NOTE)
      )
        return false;
      if (
        (caseIds.length > 0 ||
          zeroCaseExploredGap !== null ||
          permissionEnded ||
          planningOnly ||
          exploreOnlySession) &&
        gap.includes(ZERO_CASE_FINISH_REVIEW_CONSUMED_NOTE)
      )
        return false;
      return true;
    });
    // The planner's gaps are its current view and replace the last round's;
    // an invalid round's gaps are platform notes and are kept.
    const gaps = [
      ...baseSessionGaps,
      ...(invalidPlan ? accepted.coverageGaps : (accepted.platformNotes ?? [])),
      ...reviewNotes,
      ...retries.notes,
    ];
    if (invalidPlan) {
      gaps.push(
        planExhausted
          ? `主 AI 连续 ${INVALID_PLAN_STREAK_LIMIT} 轮规划输出不合格（${invalidPlan.reasonCode}），停止继续规划并进入收尾。`
          : invalidPlan.reasonCode === 'EMPTY_DISPATCH'
            ? '主 AI 本轮说要继续派工，但没有给出任何用例或探索地址，已要求它重新规划一次。'
            : `主 AI 本轮规划输出不合格（${invalidPlan.reasonCode}），未采用其业务用例，稍后重试规划。`,
      );
    }
    if (zeroCaseFinishReviewTriggered) {
      gaps.push(ZERO_CASE_FINISH_REVIEW_PENDING_NOTE);
    } else if (zeroCaseExploredGap) {
      gaps.push(zeroCaseExploredGap);
    } else if (
      hadPendingZeroCaseFinishReview &&
      caseIds.length === 0 &&
      !permissionEnded &&
      !planningOnly &&
      !exploreOnlySession
    ) {
      gaps.push(ZERO_CASE_FINISH_REVIEW_CONSUMED_NOTE);
    }
    if (stopLossFinish)
      gaps.push(exploreStopLossFinishGap(context.exploreStopLoss ?? []));
    else if (
      !hasWork &&
      !waiting &&
      !planningOnly &&
      accepted.action === 'dispatch' &&
      !invalidPlan
    )
      gaps.push('主 AI 未提出可执行的新任务，已停止重复派工。');
    if (
      !hasWork &&
      !waiting &&
      !context.cases.length &&
      !zeroCaseFinishReviewTriggered &&
      !zeroCaseExploredGap
    )
      gaps.push(NO_EXECUTABLE_CASE_GAP);
    const document: SessionReport = {
      ...persistedSession,
      // An invalid round keeps the session reviewable so the planner gets
      // another chance; only the streak limit (or an explicit plan-only run)
      // stops planning. The fixed technical smoke is dispatched without
      // stopping planning, so its result can still be reviewed and questioned.
      status:
        accepted.action === 'ask'
          ? 'reviewing'
          : planningOnly || planExhausted
            ? 'finalizing'
            : hasWork || waiting
              ? 'working'
              : invalidPlan || zeroCaseFinishReviewTriggered
                ? 'reviewing'
                : 'finalizing',
      planningStopped: planningOnly || planExhausted,
      ...(wait ? { writeWait: wait } : {}),
      invalidPlanStreak,
      lastPlanFailure: invalidPlan,
      plan: clean(accepted.rationale),
      ...(!context.session.title && accepted.title?.trim()
        ? { title: clean(accepted.title).slice(0, 60) }
        : {}),
      caseIds: [...new Set([...context.session.caseIds, ...caseIds])],
      // Exploration history is updated only from completed results containing
      // valid PageGraph snapshots in advance(), never from accepted dispatches.
      coverageGaps: distinctGaps(gaps).slice(-100),
      ...(invalidPlan
        ? {}
        : {
            plannerGaps: distinctGaps(
              accepted.plannerGaps ?? accepted.coverageGaps,
            ).slice(0, 30),
          }),
      // Defaults the planner chose instead of asking, shown with the report.
      ...(context.session.assumptions?.length || accepted.assumptions?.length
        ? {
            // The same default restated with other spacing or punctuation
            // is one assumption.
            assumptions: [
              ...new Map(
                [
                  ...(context.session.assumptions ?? []),
                  ...(accepted.assumptions ?? []).map((item) =>
                    clean(item).slice(0, 300),
                  ),
                ]
                  .filter(Boolean)
                  .map(
                    (item) =>
                      [
                        item.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase(),
                        item,
                      ] as const,
                  )
                  .reverse(),
              ).values(),
            ]
              .reverse()
              .slice(-SESSION_ASSUMPTION_LIMIT),
          }
        : {}),
      history: [
        ...context.session.history,
        {
          round: context.session.round,
          reason: clean(accepted.rationale),
          caseIds,
          exploreTargets: planningOnly ? [] : accepted.exploreTargets,
        },
      ].slice(-SESSION_HISTORY_LIMIT),
      ...(context.session.retests?.length || retestsAdded.length
        ? {
            retests: refreshRetests(
              [...(context.session.retests ?? []), ...retestsAdded],
              context.cases,
              context.findings,
              context,
            ).slice(-50),
          }
        : {}),
    };
    await this.write(client, run, document);
  }
  async conclude(
    client: PoolClient,
    run: Run,
    input: unknown,
    writeWaitDeadline?: number,
  ): Promise<'write_pending' | void> {
    const conclusion = parseContract('SessionConclusion', input);
    const context = await this.context(client, run);
    if (!context) throw new StorageError('NOT_FOUND');
    const ids = new Set(context.cases.map((c) => c.definition.id));
    conclusion.caseComments = conclusion.caseComments.filter((comment) =>
      ids.has(comment.caseId),
    );
    const { writeWait, ...session } = stripTransientSessionFields(
      context.session,
    );
    const aliases = context.retestFindingAliases ?? {};
    const canonical = (id: string) => canonicalFindingId(id, aliases);
    const linked = new Set(
      context.cases.flatMap(({ definition }) =>
        definition.retestOf ? [canonical(definition.retestOf)] : [],
      ),
    );
    const relevant = [
      ...new Set([
        ...(context.requestedRetestFindingIds ?? []),
        ...(writeWait?.findingIds ?? []),
      ]),
    ].filter((id) => !linked.has(canonical(id)));
    const assertions = retestAssertions(
      session.retests ?? [],
      context.cases,
      context,
    );
    const pendingOnly = (hold: CaseWriteHold | undefined) =>
      Boolean(hold?.pending && !hold.unknown);
    if (
      writeWaitDeadline !== undefined &&
      performance.now() < writeWaitDeadline &&
      (!writeWait || Date.now() < Date.parse(writeWait.deadlineAt)) &&
      (relevant.some((id) => pendingOnly(context.retestWriteHolds?.[id])) ||
        [...assertions.values()].some(isPendingRetest))
    )
      // A source may start a write after the scheduling tick queued this
      // finalizer. Reuse the fenced finish wait without holding the run lock.
      return 'write_pending';
    const blocked = new Set(
      relevant
        .filter(
          (id) =>
            context.retestWriteHolds?.[id] ||
            writeWait?.findingIds.includes(id),
        )
        .map(canonical),
    );
    const offered = context.retestFindings ?? [];
    const known = new Set([
      ...offered.map(({ finding }) => finding.id),
      ...retestClaims(session, aliases),
    ]);
    const unlisted = await readRetestTargets(
      client,
      run,
      [...blocked].filter((id) => !known.has(id)),
    );
    const retests = closeRetests(
      session,
      [...unlisted, ...offered],
      context.cases,
      context.findings,
      context,
      blocked,
      aliases,
    );
    const reviewNotes = await linkNewRetestRecurrences(
      client,
      run,
      retests.retests,
      context.findings,
      assertions,
      aliases,
    );
    const heldResult = [...assertions.values()].some(
      (assertion) =>
        !assertion.published && (assertion.hold || assertion.frozen),
    );
    await this.write(client, run, {
      ...session,
      status: 'complete',
      summary:
        context.caseWriteHolds ||
        heldResult ||
        blocked.size ||
        context.cases.some(writeUncertainVerdict) ||
        retests.retests.some((r) => !r.caseId && r.outcome === 'inconclusive')
          ? WRITE_HELD_SESSION_SUMMARY
          : safeWriteText(conclusion.overview, 4000),
      ...(retests.retests.length ? { retests: retests.retests } : {}),
      // The conclusion is the planner's final view; without one, its last
      // round's gaps stand.
      plannerGaps: [],
      coverageGaps: distinctGaps(
        [
          ...unknownCaseWriteGaps(Object.entries(context.caseWriteHolds ?? {})),
          ...unknownCaseWriteGaps(
            [...assertions]
              .filter(([, a]) => !a.published && a.hold?.unknown)
              .map(([id, a]) => [id, a.hold!]),
          ),
          ...unknownRetestWriteGaps(relevant, context.retestWriteHolds),
          ...context.session.coverageGaps,
          ...reviewNotes,
          ...(conclusion.coverageGaps.length
            ? conclusion.coverageGaps.map((gap) => safeWriteText(gap, 1000))
            : (context.session.plannerGaps ?? [])),
          ...retests.gaps,
          ...context.cases
            .filter((c) => !['passed', 'issue_found'].includes(c.outcome))
            .map((c) => `尚未验证：${c.definition.title}（${c.outcome}）`),
          ...context.findings
            .filter(
              (f) =>
                f.triageDisposition !== 'duplicate' && f.status !== 'confirmed',
            )
            .map((f) => `缺陷尚未复现确认：${f.title}（${f.status}）`),
        ],
        (gap) => safeWriteText(gap, 2000),
      ).slice(0, 100),
    });
  }
  async advance(
    client: PoolClient,
    run: Run,
    jobs: JobRow[],
  ): Promise<boolean> {
    let session = await this.read(client, run);
    if (!session) return false;
    const breakerOpen = await authProfileLoginBreakerOpen(client, run);
    if (
      breakerOpen &&
      !session.coverageGaps.includes(AUTH_PROFILE_BREAKER_MESSAGE)
    ) {
      session = {
        ...session,
        coverageGaps: [
          ...session.coverageGaps,
          AUTH_PROFILE_BREAKER_MESSAGE,
        ].slice(-100),
      };
      await this.write(client, run, session);
    }
    const priorSignInSuccess =
      ((
        await client.query<{ succeeded: number }>(
          "SELECT count(*)::integer AS succeeded FROM auth_execution_sessions WHERE project_id=$1 AND run_id=$2 AND purpose='initializer' AND end_reason='signed_in'",
          [run.projectId, run.id],
        )
      ).rows[0]?.succeeded ?? 0) > 0;
    const observed = await observedExplorationUrls(client, run, jobs);
    const verifiedSession = reconcileExploredUrls(session, observed);
    const latestMessage =
      (
        await client.query<{ id: string }>(
          'SELECT id FROM run_messages WHERE project_id=$1 AND run_id=$2 AND actor_id IS NOT NULL ORDER BY created_at DESC,id DESC LIMIT 1',
          [run.projectId, run.id],
        )
      ).rows[0]?.id ?? null;
    const checked = await recheckExpiredReportWait(
      client,
      run,
      verifiedSession,
    );
    if (checked !== session) {
      session = checked;
      await this.write(client, run, session);
    }
    const pending = (job: JobRow) =>
      ['queued', 'running', 'waiting'].includes(job.status);
    const inCurrentContext = (job: JobRow) => {
      // Legacy in-memory fixtures do not always project the non-null key.
      if (job.unique_key === undefined) return true;
      const context = /:v(\d+):\d+$/u.exec(job.unique_key)?.[1];
      return context !== undefined && Number(context) === run.contextVersion;
    };
    // Completion watermarks are consumed only when a manager is enqueued.
    // Results arriving during its model call remain available for the next
    // review. Tick/retried finish calls cannot create competing managers.
    if (
      jobs.some(
        (job) =>
          ['coordinator', 'finalizer'].includes(job.role) &&
          pending(job) &&
          inCurrentContext(job),
      )
    )
      return true;
    const children = jobs.filter(
      (job) =>
        ['explorer', 'executor', 'reproducer'].includes(job.role) &&
        ['explore', 'execute', 'reproduce', 'recover'].includes(
          String(job.result?.['stage'] ?? job.document.summary),
        ),
    );
    const completed = children
      .filter((job) => !pending(job))
      .map((job) => job.id);
    const reviewed = new Set(session.reviewedTaskIds ?? []);
    const signInGapsOf = (tasks: readonly JobRow[]) =>
      tasks.flatMap((job) => {
        const failure = job.result?.['signInFailure'];
        if (!failure || typeof failure !== 'object' || Array.isArray(failure))
          return [];
        const code = (failure as { reasonCode?: unknown }).reasonCode;
        const text = (failure as { text?: unknown }).text;
        const breakerBlocked =
          breakerOpen && text === AUTH_PROFILE_BREAKER_MESSAGE;
        if (breakerBlocked) return [AUTH_PROFILE_BREAKER_MESSAGE];
        const transient = TRANSIENT_FAILURE_CODES.has(String(code));
        if (!transient && !priorSignInSuccess) return [];
        return [
          transient
            ? `登录未完成，任务遇到暂时性异常（${String(code)}），不会据此判定认证凭据无效，也无需询问账号；该任务本次未执行，后续可重试或补测。`
            : `本会话已有成功登录记录；后续登录任务受阻（${String(code)}），不会再次询问账号；该任务未执行，已记入覆盖缺口。`,
        ];
      });
    const exploreNotesOf = (tasks: readonly JobRow[]) =>
      tasks
        .filter((job) => job.role === 'explorer')
        .flatMap((job) => {
          const hasObservation = (observed.byTask.get(job.id)?.length ?? 0) > 0;
          const url =
            typeof job.result?.['entryUrl'] === 'string'
              ? clean(job.result['entryUrl']).slice(0, 200)
              : '目标页面';
          const warnings = Array.isArray(job.result?.['warnings'])
            ? (job.result['warnings'] as unknown[]).filter(
                (warning): warning is string =>
                  typeof warning === 'string' && warning.trim().length > 0,
              )
            : [];
          const failure = job.result?.['failure'];
          const failureDetail =
            failure &&
            typeof failure === 'object' &&
            typeof (failure as { detail?: unknown }).detail === 'string'
              ? [(failure as { detail: string }).detail]
              : [];
          const reasons = (warnings.length ? warnings : failureDetail).filter(
            (warning) => !isLegacyExploreWriteNote(warning),
          );
          if (reasons.length)
            return reasons.map((warning) => {
              const text = safeWriteText(warning, 300);
              if (text === EXPLORE_WRITE_STOP_NOTE) return text;
              if (
                text.startsWith(
                  '探索任务没有关联具体用例，不能执行已分类的业务写操作。',
                )
              )
                return EXPLORE_WRITE_SKIPPED_NOTE;
              const status = hasObservation
                ? '已取得有效观察，但后续探索受阻'
                : '受阻，未取得有效观察';
              return `探索 ${url} ${status}：${text}`;
            });
          if (hasObservation) return [];
          return [`探索 ${url} 未取得有效观察（任务结果未包含有效页面快照）。`];
        });
    const finished = children.filter((job) => !pending(job));
    const fresh = finished.filter((job) => !reviewed.has(job.id));
    const transientSignInGaps = signInGapsOf(fresh);
    const exploreNotes = exploreNotesOf(fresh);
    if (exploreNotes.length || transientSignInGaps.length) {
      // An explore or transient sign-in that failed the same way again is
      // counted ("…（×3）") over every finished task, so a tick that runs
      // before the review cannot inflate it. Write refusals and the
      // after-success sign-in note say the same thing every time: once.
      const once = (note: string) =>
        note === EXPLORE_WRITE_STOP_NOTE ||
        note === EXPLORE_WRITE_SKIPPED_NOTE ||
        note === AUTH_PROFILE_BREAKER_MESSAGE ||
        note.startsWith('本会话已有成功登录记录');
      const notes = [...exploreNotes, ...transientSignInGaps];
      const totals = new Map<string, number>();
      for (const note of [
        ...exploreNotesOf(finished),
        ...signInGapsOf(finished),
      ])
        totals.set(note, (totals.get(note) ?? 0) + 1);
      session = {
        ...session,
        coverageGaps: withRepeatCounts(
          [...new Set([...session.coverageGaps, ...notes.filter(once)])],
          [...new Set(notes.filter((note) => !once(note)))].map(
            (note) => [note, totals.get(note) ?? 1] as const,
          ),
        ).slice(-100),
      };
    }
    const hasNewResult = completed.some((id) => !reviewed.has(id));
    const hasNewMessage = latestMessage !== (session.messageCursor ?? null);
    const mayWait =
      run.phase !== 'finalize' &&
      session.status !== 'complete' &&
      run.effectiveConfig.taskIntent !== 'plan';
    let settledDecision = false;
    if (
      mayWait &&
      session.writeWait &&
      (session.writeWait.findingIds.length || session.writeWait.caseIds.length)
    ) {
      const checked = await checkDeferredWrites(
        client,
        run,
        session,
        session.writeWait,
      );
      if (checked.session !== session)
        await this.write(client, run, checked.session);
      session = checked.session;
      settledDecision = checked.cleared;
    }
    const invalidPlanStreak = session.invalidPlanStreak ?? 0;
    // An invalid round is immediately re-planned while nothing is in flight:
    // there is no new result to wait for, and the streak limit plus the round
    // limit and budget bound the number of paid attempts.
    const retryInvalidPlan =
      invalidPlanStreak > 0 &&
      invalidPlanStreak < INVALID_PLAN_STREAK_LIMIT &&
      !session.planningStopped &&
      !waitingForWrites(session.writeWait) &&
      !children.some(pending);
    const pendingZeroCaseFinishReview =
      session.status === 'reviewing' &&
      !session.planningStopped &&
      session.caseIds.length === 0 &&
      hasPendingZeroCaseFinishReviewNote(session) &&
      session.history.at(-1)?.round === session.round &&
      !waitingForWrites(session.writeWait) &&
      !children.some(pending);
    // A finished explore stopped its target (exploreStopLosses) and the
    // session has no case and no observation: another planning round can only
    // send the same explore again, so finish instead. A new user message is
    // still answered by the planner, and a confirmed credential refusal
    // without any successful sign-in keeps the planner's account question.
    let stopLossFinish: ExploreStopLoss[] = [];
    if (
      mayWait &&
      session.round > 0 &&
      !session.planningStopped &&
      session.round < SESSION_ROUND_LIMIT &&
      hasNewResult &&
      !hasNewMessage &&
      session.caseIds.length === 0 &&
      observed.snapshots === 0 &&
      !waitingForWrites(session.writeWait) &&
      !children.some(pending)
    ) {
      const stopped = exploreStopLosses(jobs, observed.byTask);
      if (stopped.length) {
        const signInFailures = await readSignInFailures(client, run);
        if (priorSignInSuccess || signInFailures.failed === 0)
          stopLossFinish = stopped;
      }
    }
    if (stopLossFinish.length) {
      session = {
        ...session,
        status: 'finalizing',
        reviewedTaskIds: [...new Set([...reviewed, ...completed])],
        coverageGaps: [
          ...new Set([
            ...session.coverageGaps,
            exploreStopLossFinishGap(stopLossFinish),
            NO_EXECUTABLE_CASE_GAP,
          ]),
        ].slice(-100),
      };
      await this.write(client, run, session);
    }
    const reviewDue =
      run.phase !== 'finalize' &&
      session.status !== 'complete' &&
      !session.planningStopped &&
      !stopLossFinish.length &&
      session.round < SESSION_ROUND_LIMIT &&
      (session.round === 0 ||
        hasNewResult ||
        hasNewMessage ||
        settledDecision ||
        retryInvalidPlan ||
        pendingZeroCaseFinishReview);
    const pendingReproductions = new Set<string>();
    const reproduced =
      run.phase !== 'finalize' && !reviewDue
        ? await this.coordinator.enqueueReproductions(
            client,
            run,
            jobs,
            session.planningStopped || session.round >= SESSION_ROUND_LIMIT
              ? undefined
              : (session.reviewedTaskIds ?? []),
            undefined,
            pendingReproductions,
          )
        : 0;
    if (reproduced && run.phase !== 'reproduce')
      run = await this.coordinator.change(client, run, 'running', 'reproduce');
    const childrenPending = reproduced > 0 || children.some(pending);
    if (session.status === 'planning' || session.status === 'reviewing') {
      const round = session.round;
      // The latest planner of the round: an interrupted one may have been
      // replaced by a retry (see Coordinator.stopTask).
      const manager = jobs
        .filter(
          (j) =>
            j.result?.['sessionRound'] === round &&
            j.role === 'coordinator' &&
            inCurrentContext(j),
        )
        .sort(
          (a, b) => (b.document.attempt ?? 1) - (a.document.attempt ?? 1),
        )[0];
      if (
        manager &&
        ['interrupted', 'failed', 'cancelled'].includes(manager.status)
      ) {
        if (!childrenPending)
          await this.coordinator.finalize(
            client,
            run,
            run.terminationReason ?? 'worker_failure',
            'completed',
          );
        return true;
      }
    }
    if (reviewDue) {
      const next: SessionReport = {
        ...session,
        round: session.round + 1,
        messageCursor: latestMessage,
        reviewedTaskIds: [...new Set([...reviewed, ...completed])],
        status: session.round ? 'reviewing' : 'planning',
      };
      await this.write(client, run, next);
      await this.coordinator.enqueue(
        client,
        run,
        'coordinator',
        'plan',
        `session:${next.round}`,
        null,
        1,
        { sessionRound: next.round },
      );
      return true;
    }
    if (session.round >= SESSION_ROUND_LIMIT && !session.planningStopped) {
      session = {
        ...session,
        status: 'finalizing',
        planningStopped: true,
        coverageGaps: [
          ...session.coverageGaps,
          '规划轮次达到上限，停止继续补测。',
        ].slice(0, 100),
      };
      await this.write(client, run, session);
    }
    // A finish proposal stops adding work until fresh results arrive. Reporting
    // is allowed only after every browser job (including waiting jobs) settles.
    if (childrenPending) return true;
    if (mayWait) {
      // A dedicated planner can propose finish without nominating a held
      // requested retest. Give those exact unattempted sources the same
      // bounded opportunity to settle. Ordinary flows do not have this guard.
      const requested =
        run.effectiveConfig.taskIntent === 'reproduce'
          ? (run.effectiveConfig.retestFindingIds ?? [])
          : [];
      const aliases = await findingAliases(client, run, [
        ...requested,
        ...(requested.length
          ? (session.retests ?? []).map(({ findingId }) => findingId)
          : []),
      ]);
      const claimed = retestClaims(session, aliases);
      const beforeWait = session.writeWait;
      const unclaimed = [
        ...new Set(requested.map((id) => canonicalFindingId(id, aliases))),
      ].filter(
        (id) => !claimed.has(id) && !beforeWait?.findingIds.includes(id),
      );
      const findingHolds = await readFindingWriteHolds(
        client,
        run,
        unclaimed,
        'decision',
      );
      const deferred = [...findingHolds]
        .filter(([, hold]) => hold.pending && !hold.unknown)
        .map(([id]) => id);
      const linkedCases = (session.retests ?? []).flatMap(({ caseId }) =>
        caseId ? [caseId] : [],
      );
      const checked = await readReportWaitAssertions(
        client,
        run,
        session,
        linkedCases,
      );
      session = checked.session;
      const { assertions } = checked;
      const reportPending = [...assertions]
        .filter(([, assertion]) => isPendingRetest(assertion))
        .map(([id]) => id);
      if (
        beforeWait ||
        deferred.length ||
        reportPending.length ||
        pendingReproductions.size
      ) {
        const wait = extendWriteWait(beforeWait, deferred);
        const expired = Date.now() >= Date.parse(wait.deadlineAt);
        const changed: WriteWait = {
          ...wait,
          reportCaseIds: expired ? [] : reportPending,
          reproductionFindingIds: expired ? [] : [...pendingReproductions],
        };
        const { retests, gaps } = updateWaitingRetests(
          session,
          assertions,
          expired,
        );
        if (expired)
          for (const id of pendingReproductions)
            gaps.push(
              `缺陷复现（${id}）未执行：在等待时限内未取得关联写入结果，没有结论。`,
            );
        const beforeRetests = session.retests;
        if (
          JSON.stringify(beforeWait) !== JSON.stringify(changed) ||
          gaps.length ||
          retests?.some((r, i) => r !== beforeRetests![i])
        ) {
          session = {
            ...session,
            ...(retests ? { retests } : {}),
            writeWait: changed,
            coverageGaps: distinctGaps([
              ...session.coverageGaps,
              ...gaps,
            ]).slice(-100),
          };
          // A source first noticed after the existing deadline gets no new
          // window, including a never-dispatched named retest at conclusion.
          if (expired && deferred.length)
            session = (await checkDeferredWrites(client, run, session, changed))
              .session;
          await this.write(client, run, session);
        }
        if (waitingForWrites(session.writeWait)) return true;
      }
    }
    if (!['finalizing', 'complete'].includes(session.status))
      await this.write(client, run, {
        ...session,
        status: 'finalizing',
      });
    if (run.phase !== 'finalize')
      run = await this.coordinator.change(client, run, 'running', 'finalize');
    const finalizer = jobs
      .filter((job) => job.role === 'finalizer' && inCurrentContext(job))
      .sort((a, b) => (b.document.attempt ?? 1) - (a.document.attempt ?? 1))[0];
    if (finalizer && !pending(finalizer))
      await this.coordinator.finalize(
        client,
        run,
        run.terminationReason ??
          (finalizer.status === 'succeeded' ? 'normal' : 'worker_failure'),
        'completed',
      );
    else
      await this.coordinator.enqueue(
        client,
        run,
        'finalizer',
        'finalize',
        'session-report',
        null,
      );
    return true;
  }
  /** Session-managed runs only (null otherwise): the terminal reason the run
   * and its report share, and whether there is progress worth keeping. */
  async finishRun(
    client: PoolClient,
    run: Run,
    reason: string,
    caseSummary?: {
      planned: number;
      attempted: number;
      passed: number;
      issueFound: number;
      blocked: number;
      inconclusive: number;
      notRun: number;
    },
    status: 'completed' | 'cancelled' = 'completed',
  ): Promise<{ progress: boolean; reason: string } | null> {
    const document = await this.read(client, run);
    if (!document) return null;
    const { writeWait, ...stored } = document;
    const linkedCaseIds = (stored.retests ?? []).flatMap(({ caseId }) =>
      caseId ? [caseId] : [],
    );
    const cases = await readSessionCases(client, run, linkedCaseIds);
    const session =
      stored.status === 'complete'
        ? stored
        : await bindLegacyRetestVerdicts(client, run, stored, cases);
    const holds = await readCaseWriteHolds(
      client,
      run,
      run.effectiveConfig.actionPolicy === 'approved_workflows'
        ? undefined
        : linkedCaseIds,
      'report',
    );
    const requested = run.effectiveConfig.retestFindingIds ?? [];
    const aliases = await findingAliases(client, run, [
      ...requested,
      ...(writeWait?.findingIds ?? []),
      ...(session.retests ?? []).map(({ findingId }) => findingId),
    ]);
    const canonical = (id: string) => canonicalFindingId(id, aliases);
    const linked = new Set(
      (session.retests ?? []).flatMap((r) =>
        r.caseId ? [canonical(r.findingId)] : [],
      ),
    );
    const deferred = new Set(
      (writeWait?.findingIds ?? [])
        .map(canonical)
        .filter((id) => !linked.has(id)),
    );
    const relevant = [
      ...new Set([...requested.map(canonical), ...deferred]),
    ].filter((id) => !linked.has(id));
    const findingHolds = await readFindingWriteHolds(
      client,
      run,
      relevant,
      'decision',
    );
    const blocked = new Set([...deferred, ...findingHolds.keys()]);
    const claimed = retestClaims(session, aliases);
    const targets = await readRetestTargets(
      client,
      run,
      [...blocked].filter((id) => !claimed.has(id)),
    );
    const decisionHolds = await readCaseWriteHolds(
      client,
      run,
      session.status === 'complete' ? [] : linkedCaseIds,
      'decision',
    );
    const retestHolds = {
      caseWriteHolds: Object.fromEntries(holds),
      caseDecisionWriteHolds: Object.fromEntries(decisionHolds),
    };
    const assertions = retestAssertions(
      session.retests ?? [],
      cases,
      retestHolds,
    );
    const heldResult = [...assertions.values()].some(
      (assertion) =>
        !assertion.published && (assertion.hold || assertion.frozen),
    );
    const findings =
      cases.length && session.status !== 'complete'
        ? await readSessionFindings(client, run)
        : [];
    const needsFallbackSummary =
      !session.summary?.trim() && preservesPartialProgress(reason);
    const reportFindings =
      preservesPartialProgress(reason) &&
      !findings.length &&
      stored.caseIds.length &&
      session.status !== 'complete'
        ? await readSessionFindings(client, run)
        : findings;
    const exploredCount =
      (session.exploredUrls?.length ?? 0) +
      (session.signedOutExploredUrls?.length ?? 0);
    const attemptedCount =
      caseSummary?.attempted ??
      cases.filter((c) => c.outcome !== 'not_run').length;
    const plannedCount = caseSummary?.planned ?? stored.caseIds.length;
    const uniqueFindingsCount = reportFindings.filter(
      (f) => f.triageDisposition !== 'duplicate',
    ).length;
    // Explored pages or findings: progress worth keeping when the model fails.
    const hasSessionProgress = exploredCount > 0 || uniqueFindingsCount > 0;
    const outcomeFacts = {
      status,
      reason,
      taskIntent: run.effectiveConfig.taskIntent,
      attempted: attemptedCount,
      findings: uniqueFindingsCount,
      reachedPage: exploredCount > 0,
      permissionQuestion: endedOnPermissionQuestion([
        ...session.coverageGaps,
        ...(session.plannerGaps ?? []),
      ]),
    };
    // Only when the rule could apply: did any explorer page (other than the
    // platform's own sign-in steps) answer below 400? Entry pages that only
    // answered 4xx/5xx are not a reached page. No answer keeps the page.
    if (
      outcomeFacts.reachedPage &&
      sessionTerminalReason({ ...outcomeFacts, reachedPage: false }) !== reason
    )
      outcomeFacts.reachedPage = await explorerReachedPage(client, run);
    const effectiveReason = sessionTerminalReason(outcomeFacts);
    let fallbackSummary = session.summary;
    if (needsFallbackSummary && (attemptedCount > 0 || hasSessionProgress)) {
      const passedCount =
        caseSummary?.passed ??
        cases.filter((c) => c.outcome === 'passed').length;
      const issueCount =
        caseSummary?.issueFound ??
        cases.filter((c) => c.outcome === 'issue_found').length;
      const blockedCount =
        caseSummary?.blocked ??
        cases.filter((c) => c.outcome === 'blocked').length;
      const inconclusiveCount =
        caseSummary?.inconclusive ??
        cases.filter((c) => c.outcome === 'inconclusive').length;
      const notRunCount =
        caseSummary?.notRun ?? Math.max(0, plannedCount - attemptedCount);
      fallbackSummary = safeWriteText(
        `运行因 ${reason} 提前收尾，未生成 AI 总结；以下为服务端实测记录汇总：已执行用例 ${attemptedCount}/${plannedCount} 条（通过 ${passedCount}、发现问题 ${issueCount}、受阻 ${blockedCount}、未定论 ${inconclusiveCount}、未执行 ${notRunCount}），记录缺陷 ${uniqueFindingsCount} 项，已探索页面 ${exploredCount} 个。请以服务端记录的执行用例、判定和证据为准；未覆盖的业务功能不得视为通过。`,
        4000,
      );
    } else if (
      effectiveReason === 'normal' &&
      attemptedCount === 0 &&
      plannedCount === 0 &&
      exploredCount > 0 &&
      !session.summary?.trim()
    ) {
      const zeroCaseGap = session.coverageGaps.find(isZeroCaseExploredGap);
      if (zeroCaseGap) fallbackSummary = safeWriteText(zeroCaseGap, 4000);
    }
    const candidateSummary = session.summary?.trim()
      ? session.summary
      : fallbackSummary;
    const retests = closeRetests(
      session,
      targets,
      // Once a finalizer has recorded a bounded no-conclusion, a later
      // settlement is not a new attempt and must not rewrite that outcome.
      session.status === 'complete' ? [] : cases,
      findings,
      retestHolds,
      blocked,
      aliases,
    );
    const reviewNotes = await linkNewRetestRecurrences(
      client,
      run,
      retests.retests,
      findings,
      assertions,
      aliases,
    );
    const writeGaps = [
      ...unknownCaseWriteGaps(holds),
      ...unknownCaseWriteGaps(
        [...assertions]
          .filter(([, a]) => !a.published && a.hold?.unknown)
          .map(([id, a]) => [id, a.hold!]),
      ),
      ...unknownRetestWriteGaps(relevant, Object.fromEntries(findingHolds)),
    ];
    await this.write(client, run, {
      ...session,
      status: 'complete',
      summary:
        (holds.size ||
          heldResult ||
          blocked.size ||
          cases.some(writeUncertainVerdict) ||
          retests.retests.some(
            (r) => !r.caseId && r.outcome === 'inconclusive',
          )) &&
        candidateSummary
          ? WRITE_HELD_SESSION_SUMMARY
          : candidateSummary,
      ...(retests.retests.length ? { retests: retests.retests } : {}),
      coverageGaps:
        effectiveReason === 'normal' &&
        !writeGaps.length &&
        !reviewNotes.length &&
        !retests.gaps.length
          ? session.coverageGaps
          : distinctGaps(
              [
                ...writeGaps,
                ...session.coverageGaps,
                ...reviewNotes,
                ...retests.gaps,
                ...(effectiveReason === 'normal'
                  ? []
                  : [
                      `运行提前结束：${effectiveReason}，覆盖范围以实际执行记录为准。`,
                    ]),
              ],
              (gap) => safeWriteText(gap, 2000),
            ).slice(0, 100),
    });
    return { progress: hasSessionProgress, reason: effectiveReason };
  }
}
