import type { PoolClient } from 'pg';
import {
  validateContract,
  type CaseRecord,
  type Run,
  type Verdict,
} from '@localqa/contracts';
import { taskKey } from '@localqa/domain';
import { minimumNavigationCaseActions } from './session-planning.js';

const REPEATABLE_AGENT_BLOCKER_CODES = new Set([
  'AGENT_BLOCKED',
  'AGENT_INCONCLUSIVE',
]);

function unresolved(record: CaseRecord, verdict: Verdict) {
  if (
    verdict.caseId !== record.definition.id ||
    !['blocked', 'inconclusive'].includes(verdict.status) ||
    !REPEATABLE_AGENT_BLOCKER_CODES.has(verdict.reasonCode)
  )
    return null;

  // Deliberately exclude ENVIRONMENT_BLOCKED, DATA_INSUFFICIENT, and
  // PLATFORM_LIMITATION: unchanged target prerequisites are not an agent loop
  // or a case-action-cap diagnosis. The planner may retry only after new
  // evidence establishes a changed prerequisite.
  // Criterion IDs and state locate the unfinished check in the frozen case.
  // A reason supplied by the reporting model cannot prove an action or cause.
  const results = new Map(
    verdict.criterionResults.map((item) => [item.criterionId, item.result]),
  );
  const criteria = record.definition.criteria;
  if (
    verdict.criterionResults.length !== criteria.length ||
    results.size !== criteria.length ||
    criteria.some(({ id }) => !results.has(id))
  )
    return null;
  const ids = criteria.filter(({ id }) => results.get(id) === 'unknown');
  return ids.length
    ? {
        ids: ids.map(({ id }) => id),
        state: JSON.stringify(criteria.map(({ id }) => [id, results.get(id)])),
      }
    : null;
}

interface ExecutionEvidence {
  attempt_id: string;
  job_id: string;
  job_attempt: number;
  unique_key: string;
  action_limit: unknown;
  verdict: unknown;
}

/** A platform-authored limit marker plus actual charged actions is evidence;
 * a report's `reason` or grantDenials labels without bound targets are not. */
function reachedCaseCap(row: ExecutionEvidence, maxActions: number): boolean {
  const limit = row.action_limit as {
    maxActions?: unknown;
    actionsUsed?: unknown;
  } | null;
  return (
    limit?.maxActions === maxActions &&
    (limit.actionsUsed === maxActions - 1 || limit.actionsUsed === maxActions)
  );
}

/** Only called after retry eligibility/authority checks, with the run locked.
 * Require two real completions. Failed, recovered or invalidated executor
 * attempts remain ordering barriers; independent reproduction is not a retry.
 * Veto only constraints that still apply to the frozen work, never a report's
 * guess that missing data/UI/auth or transient infrastructure has not changed. */
export async function repeatedCaseBlocker(
  client: PoolClient,
  run: Run,
  record: CaseRecord,
): Promise<{ code: string; criterionIds: string[] } | null> {
  if (
    run.executionMode !== 'smoke' ||
    run.effectiveConfig.actionPolicy !== 'non_submitting' ||
    !record.verdict ||
    !unresolved(record, record.verdict)
  )
    return null;
  const maxActions = run.effectiveConfig.budget.maxActionsPerCase;
  const required = minimumNavigationCaseActions(record.definition.outline);
  // No mandatory floor can be inferred from conditional prose, even if two
  // attempts spent the cap. A data change can make the next branch shorter.
  if (required === null || required <= maxActions) return null;

  const { rows } = await client.query<ExecutionEvidence>(
    `SELECT a.id AS attempt_id,j.id AS job_id,j.attempt AS job_attempt,j.unique_key,
            v.document AS verdict,j.result->'caseActionLimit' AS action_limit
     FROM case_attempts a JOIN jobs j
       ON j.project_id=a.project_id AND j.run_id=a.run_id AND j.id=a.task_id
     LEFT JOIN verdicts v
       ON v.project_id=a.project_id AND v.case_id=a.case_id AND v.attempt_id=a.id
       AND j.case_id=a.case_id AND a.status='completed' AND j.status='succeeded'
       AND j.document->>'summary'='execute' AND j.result->>'stage'='execute'
       AND j.result->>'oracle'='agent_report' AND jsonb_typeof(j.result->'agentReport')='object'
       AND j.result->>'contextId'=CAST(a.context_id AS text) AND j.fencing_token=v.fencing_token
       AND v.valid AND NOT EXISTS (
         SELECT 1 FROM verdict_invalidations i WHERE i.project_id=v.project_id AND i.verdict_id=v.id
       )
     WHERE a.project_id=$1 AND a.run_id=$2 AND a.case_id=$3 AND a.started_at IS NOT NULL
       AND j.role='executor'
     ORDER BY a.attempt_number DESC LIMIT 2`,
    [run.projectId, run.id, record.definition.id],
  );
  const [latest, previous] = rows;
  if (
    !latest ||
    !previous ||
    !reachedCaseCap(latest, maxActions) ||
    !reachedCaseCap(previous, maxActions) ||
    latest.job_id === previous.job_id ||
    latest.attempt_id !== record.verdict.attemptId
  )
    return null;
  const read = (row: ExecutionEvidence) => {
    const key = taskKey(
      run.id,
      'executor',
      `execute:${record.definition.id}:v${record.definition.version}`,
      row.job_attempt,
      run.contextVersion,
    );
    if (row.unique_key !== key) return null;
    const parsed = validateContract('Verdict', row.verdict);
    return parsed.success && parsed.data.attemptId === row.attempt_id
      ? parsed.data
      : null;
  };
  const actual = read(latest);
  const prior = read(previous);
  if (
    !actual ||
    actual.id !== record.verdict.id ||
    !prior ||
    prior.reasonCode !== actual.reasonCode
  )
    return null;
  const newest = unresolved(record, actual);
  const earlier = unresolved(record, prior);
  return newest && earlier?.state === newest.state
    ? { code: 'CASE_ACTION_LIMIT', criterionIds: newest.ids }
    : null;
}
