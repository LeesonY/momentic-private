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

// Expand only exact same-run duplicateOf links, from the requested findings
// to their ancestors and then down to all members. UNION deduplicates each
// visited node, so even corrupt cyclic chains terminate. A chain ending in a
// cycle, dangling link or cross-run link has no canonical root; hold queries
// still include the directly visible members rather than losing their ledger.
const findingGroups = `finding_ancestors AS (
       SELECT subject_id,run_id,finding_id,duplicate_of FROM requested_findings
       UNION
       SELECT a.subject_id,f.run_id,f.id,lower(f.document->>'duplicateOf')
       FROM finding_ancestors a
       JOIN findings f ON f.project_id=$1 AND f.run_id=a.run_id AND f.id::text=a.duplicate_of
     ), finding_members AS (
       SELECT subject_id,run_id,finding_id AS member_id FROM finding_ancestors
       UNION
       SELECT m.subject_id,f.run_id,f.id FROM finding_members m
       JOIN findings f ON f.project_id=$1 AND f.run_id=m.run_id
         AND lower(f.document->>'duplicateOf')=m.member_id::text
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
    `WITH RECURSIVE ${requestedFindings}, ${findingGroups}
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

function findingSources(includePeers: boolean): string {
  return `SELECT m.subject_id,c.run_id,c.id AS case_id FROM finding_members m
       JOIN findings f ON f.project_id=$1 AND f.run_id=m.run_id AND f.id=m.member_id
       JOIN run_cases c ON c.project_id=f.project_id AND c.run_id=f.run_id AND ${findingReferencesCase}${
         includePeers
           ? `
       UNION
       SELECT m.subject_id,c.run_id,c.id FROM finding_members m
       JOIN run_cases c ON c.project_id=$1 AND lower(c.document->>'retestOf')=m.member_id::text`
           : ''
       }`;
}

/** Report only the case's own writes and its persisted retest source group.
 * Live decisions also consider exact retest peers. Admission alone adds a
 * dedicated reproduce run's requested Findings when a case lacks retestOf. */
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
     ), requested_findings AS (
       SELECT r.id AS subject_id,f.run_id,f.id AS finding_id,lower(f.document->>'duplicateOf') AS duplicate_of
       FROM requested r JOIN findings f ON f.project_id=$1 AND f.id::text=r.retest_of
       UNION
       SELECT r.id,f.run_id,f.id,lower(f.document->>'duplicateOf')
       FROM requested r JOIN findings f ON f.project_id=$1 AND f.id=ANY($4::uuid[])
       WHERE r.retest_of IS NULL
     ), ${findingGroups}, sources AS (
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
    `${requestedFindings}, ${findingGroups}, sources AS (
       ${findingSources(includePeers)}
     )`,
    [projectId, normalizedIds(findingIds)],
  );
}

/** Write admission and live related judgments both check the exact group.
 * A read-only retest may inspect, but cannot decide while its linked write
 * remains unsettled. Only the write-admission check is policy-gated. */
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
