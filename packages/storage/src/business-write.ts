import type { Run } from '@localqa/contracts';
import type { PoolClient } from 'pg';

export type BusinessWriteKind =
  'submit' | 'save' | 'create' | 'delete' | 'confirm' | 'send' | 'update';

const writeLabels: Record<BusinessWriteKind, string> = {
  submit: '提交',
  save: '保存',
  create: '新增',
  delete: '删除',
  confirm: '确认',
  send: '发送',
  update: '变更',
};

export interface ReconciliationAction {
  taskId: string;
  stepId: string | null;
  seq: number | null;
  toolName: 'click' | 'press';
  kind: BusinessWriteKind;
  sourceRunId?: string;
  sourceCaseId?: string;
}
export interface CaseWriteHold {
  unknown?: ReconciliationAction;
  pending?: ReconciliationAction;
}

export type CaseWriteHoldScope = 'report' | 'decision' | 'admission';

export const WRITE_RECONCILIATION_NOTE = '写操作结果未知，需人工核对';

/** Write-observation marker of a settled classified intent (migration 050). */
export const NO_WRITE_OBSERVED = 'none_observed';
/** Step summary shown for an intent settled with that marker. */
export const NO_WRITE_OBSERVED_SUMMARY =
  '仅打开表单或入口：观察窗口内未发现写请求，未计入业务写；防重放与重试仍按写操作对待。';

/**
 * Settle one action intent. With `noWriteObserved` (only for a succeeded,
 * classified intent) it is marked as "no write observed" while keeping its
 * business_write_kind: replay safety, retries and model-outage deferral keep
 * treating it as a write; only ledger counts and reports exclude it.
 */
export async function settleActionIntent(
  client: PoolClient,
  id: string,
  outcome: 'succeeded' | 'failed' | 'cancelled' | 'unknown',
  resultHash: string,
  noWriteObserved = false,
): Promise<void> {
  await client.query(
    `UPDATE action_intents SET outcome=$2,result_hash=$3,
       write_observation=CASE WHEN $4::boolean THEN '${NO_WRITE_OBSERVED}' ELSE write_observation END
     WHERE id=$1`,
    [id, outcome, resultHash, noWriteObserved],
  );
}

/**
 * The business writes of a run as the ledger counts them: classified,
 * non-private intents, without those the browser proved wrote nothing.
 */
export async function countLedgerBusinessWrites(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'id'>,
): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::integer AS n FROM action_intents
     WHERE project_id=$1 AND run_id=$2 AND business_write_kind IS NOT NULL
       AND auth_session_id IS NULL AND write_observation IS NULL`,
    [run.projectId, run.id],
  );
  return rows[0]?.n ?? 0;
}

export function businessWriteLabel(kind: BusinessWriteKind): string {
  return writeLabels[kind];
}
export function writeReconciliationNote(action: ReconciliationAction): string {
  const step = action.seq === null ? '' : `第 ${action.seq} 步：`;
  return `${WRITE_RECONCILIATION_NOTE}（${step}${action.toolName === 'press' ? '回车' : '点击'}「${businessWriteLabel(action.kind)}」，任务 ${action.taskId}）。`;
}
export function caseWriteHoldNote(hold: CaseWriteHold): string {
  return hold.unknown
    ? writeReconciliationNote(hold.unknown)
    : '关联的写操作尚未结算，请等待结果，不要重放。';
}

/** `sources` maps the requested case/finding to exact, persisted cases. The
 * latest item of each status is enough to explain the hold. Neither success
 * nor a new attempt/fence erases unresolved rows on other jobs of that case.
 * Step sequence, tool name and classification are safe; no text/values/URLs.
 */
async function readHolds(
  client: PoolClient,
  sources: string,
  params: readonly unknown[],
): Promise<Map<string, CaseWriteHold>> {
  const { rows } = await client.query<{
    subject_id: string;
    outcome: 'unknown' | 'pending';
    task_id: string;
    source_run_id: string;
    source_case_id: string;
    step_id: string | null;
    seq: number | null;
    tool_name: ReconciliationAction['toolName'];
    kind: BusinessWriteKind;
  }>(
    `WITH RECURSIVE ${sources}, ranked AS (
       SELECT src.subject_id,a.outcome,a.task_id,src.run_id AS source_run_id,
              src.case_id AS source_case_id,s.id AS step_id,s.seq,
              a.tool_call->>'name' AS tool_name,a.business_write_kind AS kind,
              row_number() OVER (PARTITION BY src.subject_id,a.outcome
                ORDER BY s.document->>'createdAt' DESC NULLS LAST,a.id DESC) AS n
       FROM sources src JOIN jobs j ON j.project_id=$1 AND j.run_id=src.run_id AND j.case_id=src.case_id
       JOIN action_intents a ON a.project_id=j.project_id AND a.run_id=j.run_id AND a.task_id=j.id
       LEFT JOIN steps s ON s.project_id=a.project_id AND s.run_id=a.run_id AND s.task_id=a.task_id AND s.action_id=a.id
       WHERE a.auth_session_id IS NULL AND a.business_write_kind IS NOT NULL
         AND a.outcome IN ('unknown','pending')
     ) SELECT subject_id,outcome,task_id,source_run_id,source_case_id,step_id,seq,tool_name,kind FROM ranked WHERE n=1`,
    [...params],
  );
  const holds = new Map<string, CaseWriteHold>();
  for (const row of rows) {
    const hold = holds.get(row.subject_id) ?? {};
    hold[row.outcome] = {
      taskId: row.task_id,
      stepId: row.step_id,
      seq: row.seq,
      toolName: row.tool_name,
      kind: row.kind,
      ...(row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
      ...(row.source_case_id ? { sourceCaseId: row.source_case_id } : {}),
    };
    holds.set(row.subject_id, hold);
  }
  return holds;
}

const normalizedIds = (ids: readonly string[]) => [
  ...new Set(ids.map((id) => id.toLowerCase())),
];

// Every visible Finding of the project, read once per query. Joining the base
// table inside the recursions below re-ran its plpgsql row policy
// (can_project, run_visible) for every probe of every step (b3d709a, 051);
// the materialized set pays it once per row. `gate` skips the read entirely
// when nothing requested can reach a Finding, which is the common case.
const projectFindings = (gate: string) => `project_findings AS MATERIALIZED (
       SELECT id,project_id,run_id,case_id,original_attempt_id,document,
              lower(document->>'duplicateOf') AS duplicate_of
       FROM findings WHERE project_id=$1 AND ${gate}
     )`;
const requestedFindingsGate = 'EXISTS (SELECT 1 FROM requested_findings)';

// Expand only exact same-run duplicateOf links, from the requested findings
// to their ancestors and then down to all members. UNION deduplicates each
// visited node, so even corrupt cyclic chains terminate. A chain ending in a
// cycle, dangling link or cross-run link has no canonical root; hold queries
// still include the directly visible members rather than losing their ledger.
const findingGroups = `finding_ancestors AS (
       SELECT subject_id,run_id,finding_id,duplicate_of FROM requested_findings
       UNION
       SELECT a.subject_id,f.run_id,f.id,f.duplicate_of
       FROM finding_ancestors a
       JOIN project_findings f ON f.project_id=$1 AND f.run_id=a.run_id AND f.id::text=a.duplicate_of
     ), finding_members AS (
       SELECT subject_id,run_id,finding_id AS member_id FROM finding_ancestors
       UNION
       SELECT m.subject_id,f.run_id,f.id FROM finding_members m
       JOIN project_findings f ON f.project_id=$1 AND f.run_id=m.run_id AND f.duplicate_of=m.member_id::text
     )`;

const requestedFindings = `requested_findings AS (
       SELECT id AS subject_id,run_id,id AS finding_id,lower(document->>'duplicateOf') AS duplicate_of
       FROM findings WHERE project_id=$1 AND id=ANY($2::uuid[])
     )`;

/** Resolve a requested visible Finding (including an old alias) to the
 * retained same-run Finding and its full group. Invalid chains are omitted;
 * knownFindingId and recurrenceOf are historical links, not duplicates. */
export async function resolveFindingGroups(
  client: PoolClient,
  projectId: string,
  findingIds: readonly string[],
): Promise<Map<string, { findingId: string; memberIds: string[] }>> {
  const groups = new Map<string, { findingId: string; memberIds: string[] }>();
  if (!findingIds.length) return groups;
  const { rows } = await client.query<{
    subject_id: string;
    finding_id: string;
    member_id: string;
  }>(
    `WITH RECURSIVE ${requestedFindings}, ${projectFindings(requestedFindingsGate)}, ${findingGroups}
     SELECT a.subject_id,a.finding_id,m.member_id FROM finding_ancestors a
     JOIN finding_members m ON m.subject_id=a.subject_id AND m.run_id=a.run_id
     WHERE a.duplicate_of IS NULL ORDER BY a.subject_id,m.member_id`,
    [projectId, normalizedIds(findingIds)],
  );
  for (const row of rows) {
    const group = groups.get(row.subject_id) ?? {
      findingId: row.finding_id,
      memberIds: [],
    };
    group.memberIds.push(row.member_id);
    groups.set(row.subject_id, group);
  }
  return groups;
}

// Use both the immutable origin and the same-run cases bound to any member
// by dedup. The case join enforces exact ownership even for JSON references.
const findingReferencesCase = `(c.id=f.case_id OR f.document->'caseIds' ? c.id::text)`;

// The particular occurrence must own the case: either its origin or a
// persisted same-run merged source. Merged sources can corroborate a verified
// recurrence, but are not evidence of the occurrence's original attempt.
const ownedRecurrenceCase = (occurrence: string) =>
  `c.project_id=${occurrence}.project_id AND c.run_id=${occurrence}.run_id
           AND (c.id=${occurrence}.case_id OR (jsonb_typeof(${occurrence}.document->'caseIds')='array' AND ${occurrence}.document->'caseIds' ? c.id::text))`;

// A later result may clear the current recurrence without undoing a verified
// association. Keep the original session.updated publication as live evidence
// and the current session as a fallback for older runs without event history.
// All three IDs must still match on one row; triage links are not aliases.
// The published prior and occurrence may be any member of the link's groups.
const publishedRecurrence = `EXISTS (
         SELECT 1 FROM (
           SELECT s.document->'retests' AS retests FROM run_sessions s
           WHERE s.project_id=$1 AND s.run_id=l.occurrence_run
           UNION ALL
           SELECT e.payload->'retests' FROM run_events e
           WHERE e.project_id=$1 AND e.run_id=l.occurrence_run AND e.type='session.updated'
         ) published
         CROSS JOIN jsonb_array_elements(
           CASE WHEN jsonb_typeof(published.retests)='array'
             THEN published.retests ELSE '[]'::jsonb END
         ) ret
         JOIN finding_roots prior ON prior.root_id=l.prior_root
           AND prior.finding_id::text=lower(ret.value->>'findingId')
         JOIN finding_roots occurrence ON occurrence.root_id=l.occurrence_root
           AND occurrence.finding_id::text=lower(ret.value->>'recurrenceFindingId')
         WHERE ret.value->>'outcome'='recurred' AND lower(ret.value->>'caseId')=l.case_id::text
       )`;

// Live scopes follow same-run duplicates, then exact retestOf targets of a
// visited Finding's source cases, or source Findings of its retest cases. An
// unpublished original attempt can only go backward. Verified recurrence is
// bidirectional. UNION visits each member once per subject, even in cycles.
//
// Every relation is computed once per query as a materialized edge list, so
// each recursion step is a join with the visited set. (The former correlated
// proof per visited pair re-scanned run_cases and findings under RLS for every
// Finding of the project in every step: quadratic in Findings, 46 s for 18.)
// - duplicate_links: exact same-run duplicateOf (child -> parent).
// - finding_roots: a Finding whose chain ends at a Finding without duplicateOf
//   has that root; cycles, dangling and cross-run links have none. Two Findings
//   are in the same duplicate group iff they share a root.
// - retest_cases: visible cases carrying retestOf, via the partial index of
//   054 (`?` keeps the estimate small without statistics, so the policy only
//   runs on these rows; a JSON null retestOf never matches below).
// - recurrence_links: occurrence f owns retest case c, whose exact retestOf
//   is a prior Finding p of another run; both endpoints have valid roots.
//   Document IDs stay text so malformed links cannot abort a ledger read.
// - live_edges: duplicates in both directions; a link backward (f -> p) when
//   f's frozen origin attempt completed, f.recurrenceOf cites p's group, or the
//   triple was published; forward (p -> f) only on a frozen case's citation or
//   a publication. Neither a later task's role/status nor the current Finding
//   version can undo the origin's provenance.
const liveFindingGroups = `duplicate_links AS MATERIALIZED (
       SELECT f.id AS finding_id,p.id AS parent_id,p.run_id FROM project_findings f
       JOIN project_findings p ON p.run_id=f.run_id AND p.id::text=f.duplicate_of
     ), finding_roots AS (
       SELECT id AS root_id,id AS finding_id FROM project_findings WHERE duplicate_of IS NULL
       UNION
       SELECT r.root_id,d.finding_id FROM finding_roots r
       JOIN duplicate_links d ON d.parent_id=r.finding_id
     ), retest_cases AS MATERIALIZED (
       SELECT id,project_id,run_id,frozen,document FROM run_cases
       WHERE project_id=$1 AND document ? 'retestOf'
         AND EXISTS (SELECT 1 FROM project_findings)
     ), recurrence_links AS MATERIALIZED (
       SELECT f.id AS occurrence_id,f.run_id AS occurrence_run,fr.root_id AS occurrence_root,
              p.id AS prior_id,p.run_id AS prior_run,pr.root_id AS prior_root,
              c.id AS case_id,c.frozen,
              (c.id=f.case_id AND c.frozen AND EXISTS (
                SELECT 1 FROM case_attempts a
                WHERE a.id=f.original_attempt_id AND a.project_id=c.project_id
                  AND a.run_id=c.run_id AND a.case_id=c.id AND a.status='completed'
                  AND a.started_at IS NOT NULL AND a.finished_at IS NOT NULL
              )) AS origin,
              EXISTS (
                SELECT 1 FROM finding_roots cited WHERE cited.root_id=pr.root_id
                  AND cited.finding_id::text=lower(f.document->>'recurrenceOf')
              ) AS cited
       FROM retest_cases c
       JOIN project_findings f ON ${ownedRecurrenceCase('f')}
       JOIN finding_roots fr ON fr.finding_id=f.id
       JOIN project_findings p ON p.id::text=lower(c.document->>'retestOf') AND p.run_id<>f.run_id
       JOIN finding_roots pr ON pr.finding_id=p.id
     ), live_edges AS MATERIALIZED (
       SELECT finding_id AS from_id,run_id AS to_run,parent_id AS to_id FROM duplicate_links
       UNION ALL
       SELECT parent_id,run_id,finding_id FROM duplicate_links
       UNION ALL
       SELECT occurrence_id,prior_run,prior_id FROM recurrence_links l
       WHERE origin OR cited OR ${publishedRecurrence}
       UNION ALL
       SELECT prior_id,occurrence_run,occurrence_id FROM recurrence_links l
       WHERE (frozen AND cited) OR ${publishedRecurrence}
     ), finding_members AS (
       SELECT subject_id,run_id,finding_id AS member_id FROM requested_findings
       UNION
       SELECT m.subject_id,e.to_run,e.to_id FROM finding_members m
       JOIN live_edges e ON e.from_id=m.member_id
     )`;

function findingSources(includePeers: boolean): string {
  return `SELECT m.subject_id,c.run_id,c.id AS case_id FROM finding_members m
       JOIN project_findings f ON f.run_id=m.run_id AND f.id=m.member_id
       JOIN run_cases c ON c.project_id=f.project_id AND c.run_id=f.run_id AND ${findingReferencesCase}${
         includePeers
           ? `
       UNION
       SELECT m.subject_id,c.run_id,c.id FROM finding_members m
       JOIN retest_cases c ON lower(c.document->>'retestOf')=m.member_id::text`
           : ''
       }`;
}

// Only a requested case with retestOf, or a dedicated reproduce run's
// requested Findings, can reach a Finding.
const requestedCasesGate = `(EXISTS (SELECT 1 FROM requested WHERE retest_of IS NOT NULL)
         OR EXISTS (SELECT 1 FROM findings WHERE project_id=$1 AND id=ANY($4::uuid[])))`;

/** Report only the case's own writes and its persisted retest source group.
 * Live decisions also consider exact retest peers, originating retests, and
 * both directions of verified recurrence. Admission alone adds a dedicated
 * reproduce run's requested Findings when a case lacks retestOf. */
export async function readCaseWriteHolds(
  client: PoolClient,
  run: Run,
  caseIds?: readonly string[],
  scope: CaseWriteHoldScope = 'report',
): Promise<Map<string, CaseWriteHold>> {
  if (
    caseIds?.length === 0 ||
    (scope === 'admission' &&
      run.effectiveConfig.actionPolicy !== 'approved_workflows')
  )
    return new Map();
  return readHolds(
    client,
    `requested AS (
       SELECT id,run_id,lower(document->>'retestOf') AS retest_of FROM run_cases
       WHERE project_id=$1 AND run_id=$2 AND ($3::uuid[] IS NULL OR id=ANY($3::uuid[]))
     ), ${projectFindings(requestedCasesGate)}, requested_findings AS (
       SELECT r.id AS subject_id,f.run_id,f.id AS finding_id,f.duplicate_of
       FROM requested r JOIN project_findings f ON f.id::text=r.retest_of
       UNION
       SELECT r.id,f.run_id,f.id,lower(f.document->>'duplicateOf')
       FROM requested r JOIN findings f ON f.project_id=$1 AND f.id=ANY($4::uuid[])
       WHERE r.retest_of IS NULL
     ), ${scope === 'report' ? findingGroups : liveFindingGroups}, sources AS (
       SELECT id AS subject_id,run_id,id AS case_id FROM requested
       UNION
       ${findingSources(scope !== 'report')}
     )`,
    [
      run.projectId,
      run.id,
      caseIds ? normalizedIds(caseIds) : null,
      scope === 'admission' && run.effectiveConfig.taskIntent === 'reproduce'
        ? normalizedIds(run.effectiveConfig.retestFindingIds ?? [])
        : [],
    ],
  );
}

async function readFindingHolds(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'effectiveConfig'>,
  findingIds: readonly string[],
  includePeers: boolean,
): Promise<Map<string, CaseWriteHold>> {
  const { projectId } = run;
  if (!findingIds.length) return new Map();
  return readHolds(
    client,
    `${requestedFindings}, ${projectFindings(requestedFindingsGate)}, ${includePeers ? liveFindingGroups : findingGroups}, sources AS (
       ${findingSources(includePeers)}
     )`,
    [projectId, normalizedIds(findingIds)],
  );
}

/** Write admission and live related judgments check exact groups, originating
 * retests, and verified recurrence. A read-only retest may inspect, but cannot
 * decide while its linked write remains unsettled. Only the write-admission
 * check is policy-gated. */
export async function readFindingWriteHolds(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'effectiveConfig'>,
  findingIds: readonly string[],
  scope: 'admission' | 'decision' = 'admission',
): Promise<Map<string, CaseWriteHold>> {
  if (
    scope === 'admission' &&
    run.effectiveConfig.actionPolicy !== 'approved_workflows'
  )
    return new Map();
  return readFindingHolds(client, run, findingIds, true);
}

/** Reporting cannot retroactively invalidate earlier retests based on later
 * peer activity. Only the immutable origin and merged source cases count. */
export async function readFindingSourceWriteHolds(
  client: PoolClient,
  run: Pick<Run, 'projectId' | 'effectiveConfig'>,
  findingIds: readonly string[],
): Promise<Map<string, CaseWriteHold>> {
  return readFindingHolds(client, run, findingIds, false);
}
