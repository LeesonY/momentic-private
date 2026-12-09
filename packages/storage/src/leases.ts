import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { parseContract } from '@localqa/contracts';
import type {
  Lease,
  Task,
  HeartbeatResult,
  TaskComplete,
  Verdict,
  CredentialMaterial,
  BudgetLimits,
} from '@localqa/contracts';
import {
  Database,
  StorageError,
  type Actor,
  requireAdmin,
} from './database.js';
import type { WorkerScope } from './database.js';
import { newToken, hashToken, hashPayload, SecretVault } from './crypto.js';
import { appendEvent } from './repositories.js';
import { WRITE_RECONCILIATION_NOTE } from './business-write.js';

export type LeaseProof = {
  taskId: string;
  fencingToken: number;
  leaseToken: string;
  contextVersion: number;
};
/** Close public OTP prompts when trusted recovery invalidates private state. */
export async function reconcileExpiredOtpInputs(
  client: PoolClient,
  projectId: string,
  runId: string,
  taskId: string,
): Promise<void> {
  const expired = await client.query<{ document: unknown }>(
    `UPDATE input_requests i
       SET document=jsonb_set(
         jsonb_set(i.document,'{status}',to_jsonb('expired'::text)),
         '{version}',to_jsonb(i.version+1)),
         version=i.version+1
       FROM auth_otp_challenges c
       WHERE c.input_id=i.id AND c.project_id=$1 AND c.run_id=$2
         AND c.task_id=$3 AND c.status='expired'
         AND i.document->>'kind'='one_time_code'
         AND i.document->>'status'='pending'
       RETURNING i.document`,
    [projectId, runId, taskId],
  );
  for (const row of expired.rows)
    await appendEvent(
      client,
      projectId,
      runId,
      'input.resolved',
      parseContract('InputRequest', row.document),
    );
}
type JobRow = {
  id: string;
  project_id: string;
  run_id: string;
  case_id: string | null;
  worker_id: string | null;
  lease_until: Date | null;
  fencing_token: string;
  status: Task['status'];
  role: Task['role'];
  document: Task;
  context_version: number;
  run_status: string;
  run_termination_reason?: string | null;
  started_at?: Date | null;
  finished_at?: Date | null;
  lease_active?: boolean;
};
/** Recover only records a verdict; a finalize task can still call the model. */
export function isLocalRecovery(
  job: Pick<JobRow, 'role' | 'document'>,
): boolean {
  // The stage in result can be overwritten by a legacy completion payload.
  return job.role === 'executor' && job.document.summary === 'recover';
}
const localRecoveryStopReasons = [
  'input_timeout',
  'model_failure',
  'setup_failure',
] as const;
const localRecoveryStopSql = localRecoveryStopReasons
  .map((reason) => `'${reason}'`)
  .join(',');
export function isLocalRecoveryStop(
  reason: string | null | undefined,
): boolean {
  return localRecoveryStopReasons.some((stop) => stop === reason);
}

export const pendingInputExpired =
  "(i.document->>'expiresAt')::timestamptz <= clock_timestamp()";
const expiredPendingInputSql = (project: string, run: string) =>
  `EXISTS (SELECT 1 FROM input_requests i WHERE i.project_id=${project} AND i.run_id=${run}
    AND i.document->>'status'='pending' AND ${pendingInputExpired})`;

/** Requires the service role and a locked run; never reads the private OTP table. */
export async function hasExpiredPendingInput(
  client: PoolClient,
  projectId: string,
  runId: string,
): Promise<boolean> {
  const result = await client.query<{ expired: boolean }>(
    `SELECT ${expiredPendingInputSql('$1', '$2')} AS expired`,
    [projectId, runId],
  );
  return result.rows[0]!.expired;
}

// The first stop event is immutable. Its payload holds the DB timestamp of
// the transition (created_at defaults to the transaction start, not the stop).
// Later messages, heartbeats and ticks cannot extend this wall-clock window.
const recoveryDeadlineSql = (project: string, run: string) =>
  `(SELECT (e.payload->>'updatedAt')::timestamptz + interval '45 seconds'
    FROM run_events e WHERE e.project_id=${project} AND e.run_id=${run}
      AND e.type='run.updated' AND e.payload->>'status'='running'
      AND e.payload->>'terminationReason' IN (${localRecoveryStopSql})
    ORDER BY e.seq LIMIT 1)`;

export async function localRecoveryOpen(
  client: PoolClient,
  projectId: string,
  runId: string,
): Promise<boolean> {
  const result = await client.query<{ recovery_open: boolean | null }>(
    `SELECT ${recoveryDeadlineSql('$1', '$2')} > clock_timestamp() AS recovery_open`,
    [projectId, runId],
  );
  return result.rows[0]?.recovery_open === true;
}

const budgetClosedSql = (project: string, run: string) =>
  `EXISTS (SELECT 1 FROM run_budgets cutoff WHERE cutoff.project_id=${project} AND cutoff.run_id=${run}
    AND (cutoff.used->>'activeSeconds')::integer >= (cutoff.limits->>'maxActiveSeconds')::integer)`;

export type ActiveTimeSample = {
  sampleAt: number;
  active: boolean;
  carry: number;
};

/** Settle and sample active time while holding the run lock. */
export async function pulseActiveTime(
  client: PoolClient,
  projectId: string,
  runId: string,
): Promise<void> {
  const state = (
    await client.query<{
      active_sample: ActiveTimeSample | null;
      milliseconds: string | number;
      active: boolean;
    }>(
      `SELECT rb.active_sample,
              extract(epoch FROM clock_timestamp())*1000 AS milliseconds,
              EXISTS(SELECT 1 FROM jobs WHERE project_id=$1 AND run_id=$2 AND status='running') AS active
       FROM run_budgets rb
       WHERE rb.project_id=$1 AND rb.run_id=$2`,
      [projectId, runId],
    )
  ).rows[0];
  if (!state) return;
  // Backward-compatible one-time fallback for in-flight runs started before
  // migration 059 populated run_budgets.active_sample. Never appends to
  // audit_log again once written to run_budgets.
  let previous = state.active_sample ?? undefined;
  if (!previous) {
    previous = (
      await client.query<{ redacted_summary: ActiveTimeSample }>(
        "SELECT redacted_summary FROM audit_log WHERE project_id=$1 AND object_id=$2 AND action='active.sample' ORDER BY created_at DESC,id DESC LIMIT 1",
        [projectId, runId],
      )
    ).rows[0]?.redacted_summary;
  }
  const now = Number(state.milliseconds);
  const active = Boolean(state.active);
  const elapsed = previous?.active
    ? Math.max(0, (now - previous.sampleAt) / 1000)
    : 0;
  const seconds = elapsed + (previous?.carry ?? 0);
  const whole = Math.floor(seconds);
  const nextSample: ActiveTimeSample = {
    sampleAt: now,
    active,
    carry: seconds - whole,
  };
  if (whole) {
    await client.query(
      "UPDATE run_budgets SET used=jsonb_set(used,'{activeSeconds}',to_jsonb((used->>'activeSeconds')::integer+$3::integer)),active_sample=$4 WHERE project_id=$1 AND run_id=$2",
      [projectId, runId, whole, nextSample],
    );
  } else {
    await client.query(
      'UPDATE run_budgets SET active_sample=$3 WHERE project_id=$1 AND run_id=$2',
      [projectId, runId, nextSample],
    );
  }
}

const dto = (row: JobRow): Task => {
  const started = row.started_at ? new Date(row.started_at).getTime() : null;
  const ended = row.finished_at
    ? new Date(row.finished_at).getTime()
    : Date.now();
  return parseContract('Task', {
    ...row.document,
    status: row.status,
    elapsedSeconds:
      started !== null && Number.isFinite(started) && ended >= started
        ? Math.max(1, Math.ceil((ended - started) / 1000))
        : 0,
  });
};
function duration(seconds: number): void {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 45)
    throw new StorageError('VALIDATION_ERROR');
}
/** A run may wait this long in total for provider outages before failing. */
export const RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS = 3600;
/** A claimed half-open probe holds the probe slot until its first model call. */
export const CLAIM_PROBE_LEASE_SECONDS = 120;

function jobModelProfileSql(jobAlias = 'j', runAlias = 'r'): string {
  return `(CASE ${jobAlias}.role
    WHEN 'explorer' THEN ${runAlias}.effective_config->'models'->'explorer'->>'profileId'
    WHEN 'executor' THEN ${runAlias}.effective_config->'models'->'executor'->>'profileId'
    WHEN 'reproducer' THEN ${runAlias}.effective_config->'models'->'reproducer'->>'profileId'
    ELSE ${runAlias}.effective_config->'models'->'coordinator'->>'profileId'
  END)`;
}

/**
 * The job calls a model whose breaker is open, or half-open with another
 * task holding the probe. The uncorrelated EXISTS is an InitPlan evaluated
 * once per statement: while every breaker is closed the correlated part is
 * never reached.
 */
function modelCircuitHoldSql(jobAlias = 'j', runAlias = 'r'): string {
  return `(COALESCE(${jobAlias}.document->>'summary','') NOT IN ('preflight','recover')
    AND EXISTS (SELECT 1 FROM model_profile_circuit_breakers WHERE state <> 'closed')
    AND EXISTS (
      SELECT 1 FROM model_profile_circuit_breakers mb
      WHERE mb.state <> 'closed'
        AND mb.profile_id::text = ${jobModelProfileSql(jobAlias, runAlias)}
        AND (
          (mb.cooldown_until IS NOT NULL AND mb.cooldown_until > clock_timestamp())
          OR (mb.probe_lease_until IS NOT NULL AND mb.probe_lease_until > clock_timestamp()
            AND mb.probe_task_id IS DISTINCT FROM ${jobAlias}.id)
        )
    ))`;
}

/** The run has used its whole outage wait allowance (closed plus current wait). */
function runOutageWaitSpentSql(runId: string): string {
  return `EXISTS (SELECT 1 FROM run_model_outage_waits w WHERE w.run_id=${runId}
    AND (w.waited_seconds >= ${RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS}
      OR (w.waiting_since IS NOT NULL AND w.exhausted_at <= clock_timestamp())))`;
}

/** Held by a model breaker, unless the run's outage wait allowance is spent. */
function modelCircuitOpenSql(jobAlias = 'j', runAlias = 'r'): string {
  return `(${modelCircuitHoldSql(jobAlias, runAlias)}
    AND NOT ${runOutageWaitSpentSql(`${runAlias}.id`)})`;
}

/**
 * Start the outage wait of runs whose ready model work an open breaker holds.
 * Only the first held tick of a wait writes; closing the breaker ends it.
 */
export async function startHeldModelOutageWaits(
  client: PoolClient,
  projectId: string,
): Promise<number> {
  const active = (
    await client.query<{ active: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM model_profile_circuit_breakers WHERE state <> 'closed') AS active",
    )
  ).rows[0];
  if (!active?.active) return 0;
  const started = await client.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,updated_at)
     SELECT DISTINCT ON (r.id) r.project_id, r.id, mb.profile_id, clock_timestamp(),
       clock_timestamp()+${RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS}*interval '1 second', clock_timestamp()
     FROM jobs j
     JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
     JOIN model_profile_circuit_breakers mb
       ON mb.state <> 'closed' AND mb.profile_id::text = ${jobModelProfileSql('j', 'r')}
     WHERE j.project_id=$1 AND j.status='queued' AND j.available_at<=clock_timestamp()
       AND r.status IN ('queued','running')
       AND ${modelCircuitHoldSql('j', 'r')}
     ORDER BY r.id, mb.profile_id
     ON CONFLICT (run_id) DO UPDATE SET
       profile_id=EXCLUDED.profile_id,
       waiting_since=EXCLUDED.waiting_since,
       exhausted_at=EXCLUDED.waiting_since
         + GREATEST(0, ${RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS} - run_model_outage_waits.waited_seconds) * interval '1 second',
       updated_at=EXCLUDED.updated_at
     WHERE run_model_outage_waits.waiting_since IS NULL
       AND EXISTS (
         SELECT 1 FROM model_profile_circuit_breakers cb
         WHERE cb.profile_id=EXCLUDED.profile_id AND cb.state <> 'closed'
       )`,
    [projectId],
  );
  return started.rowCount ?? 0;
}

/**
 * Clear residual open outage waits in this project whose breaker is already
 * closed (or absent) or whose run is terminal. Preserves existing
 * waited_seconds without adding post-close wall time, so an orphaned row
 * cannot falsely exhaust the 60-minute outage wait allowance.
 */
export async function reconcileStaleModelOutageWaits(
  client: PoolClient,
  projectId: string,
): Promise<number> {
  const cleared = await client.query(
    `UPDATE run_model_outage_waits w
     SET waiting_since=NULL,exhausted_at=NULL,updated_at=clock_timestamp()
     FROM runs r
     WHERE w.project_id=$1 AND w.waiting_since IS NOT NULL
       AND r.project_id=w.project_id AND r.id=w.run_id
       AND (
         r.status IN ('completed','cancelled','failed')
         OR NOT EXISTS (
           SELECT 1 FROM model_profile_circuit_breakers b
           WHERE b.profile_id=w.profile_id AND b.state <> 'closed'
         )
       )`,
    [projectId],
  );
  return cleared.rowCount ?? 0;
}

/**
 * The run-level admission gates of claimTask over the aliases j (jobs) and
 * r (runs): stop reasons, the local-recovery window, the active-time budget,
 * expired pending input and open model-profile circuit breakers. Callers that
 * pick a project before claiming use the same text, so a project is never
 * chosen for work claimTask refuses.
 */
export function claimGateSql(readRunSignals: boolean): string {
  const recoveryCandidate = readRunSignals
    ? `OR (COALESCE(r.termination_reason,'') IN (${localRecoveryStopSql}) AND
          j.role='executor' AND j.document->>'summary'='recover'
          AND ${recoveryDeadlineSql('r.project_id', 'r.id')} > clock_timestamp())`
    : '';
  return `(COALESCE(r.termination_reason,'') NOT IN ('budget_limit',${localRecoveryStopSql})
         ${recoveryCandidate})
       AND NOT ${budgetClosedSql('r.project_id', 'r.id')}
       ${
         readRunSignals
           ? `AND (COALESCE(r.termination_reason,'') IN (${localRecoveryStopSql}) OR
         NOT ${expiredPendingInputSql('r.project_id', 'r.id')})
       AND NOT ${modelCircuitOpenSql('j', 'r')}`
           : ''
       }`;
}

export function claimCapacitySql(
  controlAvailableSql: string,
  childrenAvailableSql: string,
): string {
  return `(
       ((${controlAvailableSql} AND j.role IN ('coordinator','finalizer')) OR
         (${childrenAvailableSql} AND j.role NOT IN ('coordinator','finalizer')))
       AND (j.role IN ('coordinator','finalizer') OR
         (SELECT count(*) FROM budget_reservations b JOIN jobs occupied ON occupied.project_id=b.project_id AND occupied.run_id=b.run_id AND occupied.id=b.task_id
          WHERE b.project_id=r.project_id AND b.run_id=r.id AND b.kind='concurrency' AND b.status='reserved' AND occupied.status='running' AND occupied.role NOT IN ('coordinator','finalizer'))
         < (r.effective_config->'budget'->>'concurrency')::integer)
       AND (j.role NOT IN ('coordinator','finalizer') OR NOT EXISTS(
         SELECT 1 FROM budget_reservations b JOIN jobs occupied ON occupied.project_id=b.project_id AND occupied.run_id=b.run_id AND occupied.id=b.task_id
         WHERE b.project_id=r.project_id AND b.run_id=r.id AND b.kind='concurrency' AND b.status='reserved' AND occupied.status='running' AND occupied.role IN ('coordinator','finalizer')))
     )`;
}

export function claimExclusiveSql(): string {
  return `NOT (
       -- Serial claim for session tasks using an exclusive sign-in credential:
       -- leave queued if another self-signing task on this account is running.
       -- A session explorer signs in as well, so it takes part in the same
       -- queue; an explorer enqueued as a signed-out target does not.
       r.execution_mode = 'smoke'
       AND (
         (j.role IN ('executor', 'reproducer')
           AND j.document->>'summary' IN ('execute', 'reproduce')
           AND COALESCE((SELECT c.document->>'requiresLogin' FROM run_cases c WHERE c.project_id = j.project_id AND c.run_id = j.run_id AND c.id = j.case_id), 'true') <> 'false')
         OR (j.role = 'explorer' AND j.document->>'summary' = 'explore'
           AND COALESCE(j.result->>'signedOut', 'false') <> 'true')
       )
       AND EXISTS(SELECT 1 FROM run_sessions s WHERE s.project_id = r.project_id AND s.run_id = r.id)
       AND r.auth_profile_id IS NOT NULL
       AND (
         SELECT v.document->>'sharingPolicy'
         FROM auth_profiles p
         JOIN auth_profile_versions v ON v.project_id = p.project_id AND v.auth_profile_id = p.id AND v.version = p.version
         WHERE p.project_id = r.project_id AND p.id = r.auth_profile_id AND p.deleted_at IS NULL AND NOT p.revoked
       ) = 'exclusive_run'
       AND EXISTS(
         SELECT 1
         FROM jobs other_j
         JOIN runs other_r ON other_r.project_id = other_j.project_id AND other_r.id = other_j.run_id
         WHERE other_j.status = 'running'
           AND (
             (other_j.role IN ('executor', 'reproducer')
               AND other_j.document->>'summary' IN ('execute', 'reproduce')
               AND COALESCE((SELECT other_c.document->>'requiresLogin' FROM run_cases other_c WHERE other_c.project_id = other_j.project_id AND other_c.run_id = other_j.run_id AND other_c.id = other_j.case_id), 'true') <> 'false')
             OR (other_j.role = 'explorer' AND other_j.document->>'summary' = 'explore'
               AND COALESCE(other_j.result->>'signedOut', 'false') <> 'true')
           )
           AND other_r.execution_mode = 'smoke'
           AND other_r.auth_profile_id = r.auth_profile_id
           AND EXISTS(SELECT 1 FROM run_sessions other_s WHERE other_s.project_id = other_r.project_id AND other_s.run_id = other_r.id)
       )
     )`;
}

export function claimProbeAdmissionSql(): string {
  // Read the global counts through uncorrelated scalar subqueries (InitPlans):
  // the planner then checks slot capacity before the per-row gate subplans,
  // instead of after them as a join filter, so a full platform costs a cheap
  // index scan rather than every gate of every queued job.
  return claimAdmissionSql(
    '(SELECT sc.global_control FROM slot_counts sc) < $3::integer',
    `(SELECT sc.global_browser FROM slot_counts sc) < $1::integer AND
     (SELECT count(*) FROM budget_reservations b JOIN jobs occupied ON occupied.project_id=b.project_id AND occupied.run_id=b.run_id AND occupied.id=b.task_id
      WHERE b.project_id=p.id AND b.kind='concurrency' AND b.status='reserved' AND occupied.status='running' AND occupied.role NOT IN ('coordinator','finalizer')) < $2::integer`,
  );
}

export function claimAdmissionSql(
  controlAvailableSql: string,
  childrenAvailableSql: string,
): string {
  return `${claimCapacitySql(controlAvailableSql, childrenAvailableSql)}
     AND ${claimExclusiveSql()}`;
}

/**
 * The whole candidate predicate of claimTask over j (jobs) and r (runs) for
 * one project. The worker's advisory probe uses the same text, so it can only
 * differ from a claim by races, never by a gate one of them forgot.
 */
export function claimCandidateSql(
  projectIdSql: string,
  readRunSignals: boolean,
  admissionSql: string,
): string {
  return `j.project_id=${projectIdSql} AND j.status='queued' AND j.available_at<=clock_timestamp() AND r.status IN ('queued','running')
       AND ${claimGateSql(readRunSignals)}
       -- Do not promote this run across other runs' FIFO positions. Merely
       -- withhold its queued executors/explorers until its reproducer claims.
       -- This is also the exclusive-account waiting queue: blocked account
       -- users stay queued below, so the same local priority applies there.
       AND (j.role NOT IN ('executor','explorer') OR NOT EXISTS (
         SELECT 1 FROM jobs priority
         WHERE priority.project_id=j.project_id AND priority.run_id=j.run_id
           AND priority.role='reproducer' AND priority.document->>'summary'='reproduce'
           AND priority.status='queued'
           AND priority.available_at<=clock_timestamp()
       ))
       AND ${admissionSql}`;
}

/**
 * Coordinator.claim's candidate predicate for the outer project alias p, with
 * the worker's platform/project/control slot limits as $1/$2/$3 and the
 * global slot counts in the slot_counts CTE (deploy/images/project-scheduling.mjs).
 */
export function claimProbeCandidateSql(): string {
  return claimCandidateSql('p.id', true, claimProbeAdmissionSql());
}

export async function claimTask(
  client: PoolClient,
  scope: WorkerScope,
  leaseSeconds = 45,
  admission?: { children: boolean; control: boolean },
  readRunSignals = false,
): Promise<Lease | null> {
  duration(leaseSeconds);
  // input_requests/run_events are intentionally not readable by localqa_worker.
  // The deployed Coordinator and the service-actor repository use both gates.
  // The low-level worker primitive cannot issue stop-recovery leases unaudited.
  // The run lock serializes the final admission decision with stop and budget
  // changes. The candidate scan skips other workers' locked task rows.
  const row = (
    await client.query<JobRow>(
      `SELECT j.*,r.context_version,r.status run_status FROM jobs j JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
       JOIN projects p ON p.id=j.project_id AND p.deleted_at IS NULL
       WHERE ${claimCandidateSql(
         '$1',
         readRunSignals,
         admission
           ? claimAdmissionSql('$2::boolean', '$3::boolean')
           : claimExclusiveSql(),
       )}
       ORDER BY CASE WHEN j.role IN ('coordinator','finalizer') THEN 0 ELSE 1 END,j.available_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
      admission
        ? [scope.projectId, admission.control, admission.children]
        : [scope.projectId],
    )
  ).rows[0];
  if (!row) return null;
  const run = (
    await client.query<{
      context_version: number;
      status: string;
      termination_reason: string | null;
    }>(
      'SELECT context_version,status,termination_reason FROM runs WHERE project_id=$1 AND id=$2 FOR NO KEY UPDATE',
      [scope.projectId, row.run_id],
    )
  ).rows[0];
  if (
    !run ||
    !['queued', 'running'].includes(run.status) ||
    run.termination_reason === 'budget_limit'
  )
    return null;
  // A queued recovery must not turn elapsed-but-unsettled active time into
  // an existing lease at the cap. Sample with the job still queued.
  if (readRunSignals && isLocalRecovery(row))
    await pulseActiveTime(client, scope.projectId, row.run_id);
  // READ COMMITTED: use a fresh statement *after* acquiring the run lock.
  // Joining these tables into the lock query can still see a pre-stop snapshot.
  const budget = await client.query<{ budget_closed: boolean }>(
    `SELECT ${budgetClosedSql('$1', '$2')} AS budget_closed`,
    [scope.projectId, row.run_id],
  );
  if (budget.rows[0]!.budget_closed) return null;
  if (isLocalRecoveryStop(run.termination_reason)) {
    if (
      !readRunSignals ||
      !isLocalRecovery(row) ||
      !(await localRecoveryOpen(client, scope.projectId, row.run_id))
    )
      return null;
  } else if (
    readRunSignals &&
    (await hasExpiredPendingInput(client, scope.projectId, row.run_id))
  ) {
    return null;
  }
  // Re-check the model breaker after the run lock, like the gates above. A
  // claim that finds the half-open slot free becomes the probe until its
  // first model call renews the lease for that call's own deadline.
  const usesModel =
    readRunSignals &&
    !['preflight', 'recover'].includes(row.document.summary ?? '');
  let probeProfileId: string | null = null;
  if (usesModel) {
    const circuit = (
      await client.query<{
        blocked: boolean;
        probe: boolean;
        profile_id: string | null;
      }>(
        `SELECT ${modelCircuitOpenSql('j', 'r')} AS blocked,
           (EXISTS (SELECT 1 FROM model_profile_circuit_breakers WHERE state <> 'closed')
            AND EXISTS (
              SELECT 1 FROM model_profile_circuit_breakers mb
              WHERE mb.state <> 'closed'
                AND mb.profile_id::text = ${jobModelProfileSql('j', 'r')}
                AND (mb.cooldown_until IS NULL OR mb.cooldown_until <= clock_timestamp())
                AND (mb.probe_lease_until IS NULL OR mb.probe_lease_until <= clock_timestamp()
                  OR mb.probe_task_id = j.id)
            )) AS probe,
           ${jobModelProfileSql('j', 'r')} AS profile_id
         FROM jobs j JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
         WHERE j.project_id=$1 AND j.id=$2`,
        [scope.projectId, row.id],
      )
    ).rows[0];
    if (circuit?.blocked) return null;
    if (circuit?.probe && circuit.profile_id)
      probeProfileId = circuit.profile_id;
  }
  const updated = (
    await client.query<JobRow>(
      `UPDATE jobs SET status='running',started_at=COALESCE(started_at,clock_timestamp()),finished_at=NULL,worker_id=$2,lease_until=clock_timestamp()+$3::integer*interval '1 second',fencing_token=fencing_token+1 WHERE id=$1 AND status='queued' RETURNING *`,
      [row.id, scope.workerId, leaseSeconds],
    )
  ).rows[0]!;
  if (probeProfileId)
    await client.query(
      `UPDATE model_profile_circuit_breakers
       SET state='half_open',probe_task_id=$2::uuid,
         probe_lease_until=clock_timestamp()+$3::integer*interval '1 second',
         updated_at=clock_timestamp()
       WHERE profile_id::text=$1 AND state <> 'closed'
         AND (cooldown_until IS NULL OR cooldown_until <= clock_timestamp())
         AND (probe_lease_until IS NULL OR probe_lease_until <= clock_timestamp()
           OR probe_task_id = $2::uuid)`,
      [probeProfileId, updated.id, CLAIM_PROBE_LEASE_SECONDS],
    );
  const token = newToken();
  await client.query(
    'INSERT INTO task_leases(id,project_id,task_id,worker_id,fencing_token,token_hash,lease_until) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [
      randomUUID(),
      scope.projectId,
      row.id,
      scope.workerId,
      updated.fencing_token,
      hashToken(token),
      updated.lease_until,
    ],
  );
  return parseContract('Lease', {
    task: dto(updated),
    fencingToken: Number(updated.fencing_token),
    leaseToken: token,
    leaseUntil: updated.lease_until!.toISOString(),
    contextVersion: run.context_version,
  });
}
async function stoppedLeaseClosed(
  client: PoolClient,
  job: JobRow,
  readRunSignals: boolean,
): Promise<boolean> {
  if (job.run_termination_reason === 'budget_limit')
    return isLocalRecovery(job);
  if (!isLocalRecoveryStop(job.run_termination_reason)) return false;
  return (
    !isLocalRecovery(job) ||
    !readRunSignals ||
    !(await localRecoveryOpen(client, job.project_id, job.run_id))
  );
}

async function currentLease(
  client: PoolClient,
  scope: WorkerScope,
  proof: LeaseProof,
  heartbeat = false,
  readRunSignals = false,
): Promise<JobRow> {
  const row = (
    await client.query<JobRow>(
      `SELECT j.*,r.context_version,r.status run_status,(j.lease_until IS NOT NULL AND l.lease_until IS NOT NULL AND j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp()) AS lease_active FROM jobs j JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id AND l.fencing_token=j.fencing_token WHERE j.project_id=$1 AND j.id=$2 AND j.worker_id=$3 AND j.fencing_token=$4 AND j.status='running' AND l.released_at IS NULL AND l.token_hash=$5 FOR UPDATE OF j,l`,
      [
        scope.projectId,
        proof.taskId,
        scope.workerId,
        proof.fencingToken,
        hashToken(proof.leaseToken),
      ],
    )
  ).rows[0];
  if (!row) throw new StorageError('LEASE_EXPIRED');
  // Phase 1 heartbeat locks only this task's jobs/task_leases rows (FOR UPDATE
  // OF j,l above) and reads the committed run state without blocking on runs
  // FOR UPDATE held by other tasks or tick(). Non-heartbeat callers (complete,
  // submitVerdict, resolveAuth) still serialize on runs FOR UPDATE.
  const run = (
    await client.query<{
      context_version: number;
      status: string;
      termination_reason: string | null;
    }>(
      heartbeat
        ? 'SELECT context_version,status,termination_reason FROM runs WHERE project_id=$1 AND id=$2'
        : 'SELECT context_version,status,termination_reason FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE',
      [scope.projectId, row.run_id],
    )
  ).rows[0];
  if (!run) throw new StorageError('LEASE_EXPIRED');
  row.context_version = run.context_version;
  row.run_status = run.status;
  row.run_termination_reason = run.termination_reason;
  // lease_until is compared with the database clock. A still-valid lease whose
  // run context or scope no longer matches is scope change, not expiry.
  if (row.lease_until == null || row.lease_active !== true)
    throw new StorageError('LEASE_EXPIRED');
  if (isLocalRecoveryStop(run.termination_reason) && isLocalRecovery(row)) {
    // The fence is locked, but the lease may have elapsed while waiting for
    // the run lock. Do not let a heartbeat revive it inside the stop window.
    const lease = await client.query<{ active: boolean }>(
      `SELECT j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp() AS active
       FROM jobs j JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id AND l.fencing_token=j.fencing_token
       WHERE j.id=$1 AND l.fencing_token=$2`,
      [row.id, proof.fencingToken],
    );
    if (!lease.rows[0]?.active) throw new StorageError('LEASE_EXPIRED');
  }
  if (
    !heartbeat &&
    (row.context_version !== proof.contextVersion ||
      row.run_status !== 'running' ||
      (await stoppedLeaseClosed(client, row, readRunSignals)))
  )
    throw new StorageError('SCOPE_CHANGED');
  return row;
}

/** Settle only the newly abandoned, classified writes of a locked lease. */
async function settleClassifiedPendingWrites(
  client: PoolClient,
  job: JobRow,
  isAdmin: boolean,
): Promise<boolean> {
  const { project_id: projectId, run_id: runId } = job;
  const taskScope = [projectId, runId, job.id];
  const fenceScope = [...taskScope, job.fencing_token];
  // Completion closes the whole fence, including grants made in an older
  // context of that fence. The caller has already validated the current lease.
  const pending = `WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND fencing_token=$4
      AND outcome='pending' AND business_write_kind IS NOT NULL AND auth_session_id IS NULL`;
  const held = await client.query(
    `SELECT 1 FROM action_intents ${pending} LIMIT 1`,
    fenceScope,
  );
  if (!held.rowCount) return false;
  // localqa_worker cannot update public Steps or sample active time. Do not
  // let the low-level worker primitive close an unsettled classified write.
  if (!isAdmin) throw new StorageError('VALIDATION_ERROR');
  // currentLease initially observes expires-at before waiting for the run
  // lock. Do not use that stale observation to authorize new write-ledger
  // settlement; the job and lease locks are still held here.
  const live = await client.query<{ active: boolean }>(
    `SELECT j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp() AS active
     FROM jobs j JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id AND l.fencing_token=j.fencing_token
     WHERE j.project_id=$1 AND j.run_id=$2 AND j.id=$3 AND j.fencing_token=$4 AND l.released_at IS NULL`,
    fenceScope,
  );
  if (live.rows[0]?.active !== true) throw new StorageError('LEASE_EXPIRED');
  const intents = await client.query<{ id: string; reservation_id: string }>(
    `UPDATE action_intents SET outcome='unknown', execution_state='completed'
     ${pending} RETURNING id,reservation_id`,
    fenceScope,
  );
  if (!intents.rows.length) return false;
  const steps = await client.query<{ document: unknown }>(
    `UPDATE steps SET document=document||$5::jsonb
     WHERE project_id=$1 AND run_id=$2 AND task_id=$3
       AND action_id=ANY($4::uuid[]) AND document->>'status'='running'
     RETURNING document`,
    [
      ...taskScope,
      intents.rows.map((intent) => intent.id),
      {
        status: 'unknown',
        finishedAt: new Date().toISOString(),
        reasonCode: 'ACTION_OUTCOME_UNKNOWN',
        summary: `${WRITE_RECONCILIATION_NOTE}。`,
      },
    ],
  );
  // CAS on the corresponding action reservations: charge the full reserved
  // amount as on recovery, never charge already settled reservations again.
  const reservations = await client.query<{ reserved: Record<string, number> }>(
    `UPDATE budget_reservations SET status='unknown',charged=reserved
     WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND fencing_token=$4
       AND kind='action' AND status='reserved' AND id=ANY($5::uuid[])
     RETURNING reserved`,
    [...fenceScope, intents.rows.map((intent) => intent.reservation_id)],
  );
  await pulseActiveTime(client, projectId, runId);
  if (reservations.rows.length) {
    const budget = (
      await client.query<{
        used: Record<string, number>;
        reserved: Record<string, number>;
        limits: BudgetLimits;
      }>(
        'SELECT used,reserved,limits FROM run_budgets WHERE project_id=$1 AND run_id=$2 FOR UPDATE',
        [projectId, runId],
      )
    ).rows[0]!;
    for (const reservation of reservations.rows) {
      for (const [key, value] of Object.entries(reservation.reserved)) {
        budget.used[key] = (budget.used[key] ?? 0) + value;
        budget.reserved[key] = Math.max(0, (budget.reserved[key] ?? 0) - value);
      }
    }
    await client.query(
      'UPDATE run_budgets SET used=$3,reserved=$4 WHERE project_id=$1 AND run_id=$2',
      [projectId, runId, budget.used, budget.reserved],
    );
    await appendEvent(client, projectId, runId, 'budget.updated', {
      used: budget.used,
      limits: budget.limits,
    });
  }
  for (const { document } of steps.rows)
    await appendEvent(
      client,
      projectId,
      runId,
      'step.recorded',
      parseContract('Step', document),
    );
  return true;
}

export class LeaseRepository {
  constructor(
    private readonly db: Database,
    private readonly serviceActor?: Actor,
  ) {}
  #withRunSignals<T>(
    scope: WorkerScope,
    work: (client: PoolClient, readRunSignals: boolean) => Promise<T>,
  ): Promise<T> {
    if (this.serviceActor)
      return this.db.actor(this.serviceActor, async (client) => {
        await requireAdmin(client);
        return work(client, true);
      });
    return this.db.worker(scope, (client) => work(client, false));
  }
  claim(scope: WorkerScope, seconds = 45): Promise<Lease | null> {
    return this.#withRunSignals(scope, (client, readRunSignals) =>
      claimTask(client, scope, seconds, undefined, readRunSignals),
    );
  }
  heartbeat(
    scope: WorkerScope,
    proof: LeaseProof,
    seconds = 45,
  ): Promise<HeartbeatResult> {
    duration(seconds);
    return this.#withRunSignals(scope, async (client, readRunSignals) => {
      // Heartbeat is safe to retry under the worker's bounded retry policy;
      // do not let row locks hold its pooled connection past the lease window.
      await client.query("SET LOCAL lock_timeout = '3s'");
      const job = await currentLease(client, scope, proof, true);
      const cancelRequested =
        !['queued', 'running'].includes(job.run_status) ||
        (await stoppedLeaseClosed(client, job, readRunSignals));
      if (cancelRequested)
        return parseContract('HeartbeatResult', {
          leaseUntil: job.lease_until!.toISOString(),
          cancelRequested: true,
          contextVersion: job.context_version,
        });
      const result = await client.query<{ lease_until: Date }>(
        `UPDATE jobs SET lease_until=clock_timestamp()+$2::integer*interval '1 second' WHERE id=$1 RETURNING lease_until`,
        [job.id, seconds],
      );
      await client.query(
        'UPDATE task_leases SET lease_until=$3 WHERE task_id=$1 AND fencing_token=$2 AND released_at IS NULL',
        [job.id, proof.fencingToken, result.rows[0]!.lease_until],
      );
      return parseContract('HeartbeatResult', {
        leaseUntil: result.rows[0]!.lease_until.toISOString(),
        cancelRequested: false,
        contextVersion: job.context_version,
      });
    });
  }
  complete(
    scope: WorkerScope,
    proof: LeaseProof,
    input: TaskComplete,
  ): Promise<Task> {
    const data = parseContract('TaskComplete', input);
    if (data.fencingToken !== proof.fencingToken)
      throw new StorageError('LEASE_EXPIRED');
    return this.#withRunSignals(scope, async (client, readRunSignals) => {
      const candidate = (
        await client.query<JobRow & { result_hash: string }>(
          'SELECT j.*,r.context_version,r.status run_status FROM jobs j JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id AND l.fencing_token=j.fencing_token WHERE j.id=$1 AND j.project_id=$2 AND j.worker_id=$3 AND j.fencing_token=$4 AND l.token_hash=$5 FOR UPDATE OF j',
          [
            proof.taskId,
            scope.projectId,
            scope.workerId,
            proof.fencingToken,
            hashToken(proof.leaseToken),
          ],
        )
      ).rows[0];
      if (!candidate) throw new StorageError('LEASE_EXPIRED');
      if (
        ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(
          candidate.status,
        )
      ) {
        if (
          candidate.status !== data.status ||
          candidate.result_hash !== data.resultHash ||
          hashPayload(data.result) !== data.resultHash
        )
          throw new StorageError('IDEMPOTENCY_CONFLICT');
        return dto(candidate);
      }
      const job = await currentLease(
        client,
        scope,
        proof,
        false,
        readRunSignals,
      );
      if (hashPayload(data.result) !== data.resultHash)
        throw new StorageError('VALIDATION_ERROR');
      // After releasing this lease no action result can be submitted. Keep the
      // task's exact result/hash, but settle its classified pending ledger in
      // this transaction before making the job terminal.
      const reconciled = await settleClassifiedPendingWrites(
        client,
        job,
        readRunSignals,
      );
      // Structured role-specific result validation/atomic verdict submission is T05.
      const updated = (
        await client.query<JobRow>(
          'UPDATE jobs SET status=$2,result_hash=$3,result=$4,finished_at=clock_timestamp() WHERE id=$1 RETURNING *',
          [job.id, data.status, data.resultHash, data.result],
        )
      ).rows[0]!;
      await client.query(
        'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2',
        [job.id, proof.fencingToken],
      );
      if (reconciled)
        await pulseActiveTime(client, scope.projectId, job.run_id);
      await appendEvent(
        client,
        scope.projectId,
        job.run_id,
        'task.updated',
        dto(updated),
      );
      return dto(updated);
    });
  }
  submitVerdict(
    scope: WorkerScope,
    proof: LeaseProof,
    input: Verdict,
    payloadHash = hashPayload(input),
  ): Promise<Verdict> {
    const verdict = parseContract('Verdict', input);
    return this.#withRunSignals(scope, async (client, readRunSignals) => {
      const job = await currentLease(
        client,
        scope,
        proof,
        false,
        readRunSignals,
      );
      const attempt = (
        await client.query<{ task_id: string; case_id: string }>(
          'SELECT task_id,case_id FROM case_attempts WHERE project_id=$1 AND run_id=$2 AND id=$3',
          [scope.projectId, job.run_id, verdict.attemptId],
        )
      ).rows[0];
      if (
        !attempt ||
        attempt.task_id !== job.id ||
        attempt.case_id !== verdict.caseId
      )
        throw new StorageError('NOT_FOUND');
      const previous = (
        await client.query<{ document: Verdict; payload_hash: string }>(
          'SELECT document,payload_hash FROM verdicts WHERE project_id=$1 AND attempt_id=$2',
          [scope.projectId, verdict.attemptId],
        )
      ).rows[0];
      if (previous) {
        if (
          previous.payload_hash !== payloadHash ||
          hashPayload(verdict) !== payloadHash
        )
          throw new StorageError('IDEMPOTENCY_CONFLICT');
        return parseContract('Verdict', previous.document);
      }
      if (hashPayload(verdict) !== payloadHash)
        throw new StorageError('VALIDATION_ERROR');
      await client.query(
        'INSERT INTO verdicts(id,project_id,case_id,attempt_id,document,payload_hash,fencing_token) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [
          verdict.id,
          scope.projectId,
          verdict.caseId,
          verdict.attemptId,
          verdict,
          payloadHash,
          proof.fencingToken,
        ],
      );
      return verdict;
    });
  }
  recoverExpired(
    scope: WorkerScope,
  ): Promise<{ requeued: number; interrupted: number }> {
    return this.#withRunSignals(scope, (client, isAdmin) =>
      this.#recoverExpiredIn(client, scope, isAdmin),
    );
  }

  async #recoverExpiredIn(
    client: PoolClient,
    scope: WorkerScope,
    isAdmin: boolean,
  ): Promise<{ requeued: number; interrupted: number }> {
    const rows = await client.query<JobRow>(
      "SELECT j.* FROM jobs j WHERE j.project_id=$1 AND j.status='running' AND j.lease_until<=clock_timestamp() ORDER BY j.run_id,j.id FOR UPDATE OF j SKIP LOCKED",
      [scope.projectId],
    );
    let requeued = 0,
      interrupted = 0;
    for (const job of rows.rows) {
      // Match job -> run -> input/event ordering. Never wait for a run while
      // holding multiple expired jobs; a busy run is retried next tick.
      const run = (
        await client.query<{
          status: string;
          termination_reason: string | null;
        }>(
          'SELECT status,termination_reason FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE SKIP LOCKED',
          [scope.projectId, job.run_id],
        )
      ).rows[0];
      if (!run) continue;
      const isAuthTask = job.document?.summary === 'auth';
      const acted = Boolean(
        (
          await client.query(
            'SELECT 1 FROM action_intents WHERE project_id=$1 AND run_id=$2 AND task_id=$3 LIMIT 1',
            [scope.projectId, job.run_id, job.id],
          )
        ).rowCount,
      );
      // Reproductions get a new fenced task/context, not an unbounded requeue
      // of this task. The coordinator owns the per-finding retry/budget limit.
      // A recover task only records a verdict and has no browser: outside a
      // stop window it is safe to hand to another worker. Inside one it is
      // not requeued, so the 45 s window stays bounded.
      const canRetry =
        !isAuthTask &&
        job.role !== 'reproducer' &&
        !acted &&
        run.termination_reason !== 'budget_limit' &&
        !isLocalRecoveryStop(run.termination_reason) &&
        ['queued', 'running'].includes(run.status);
      // Lease rows retain only their expiry, not the time of the last renewal.
      // Keep that distinction explicit so logs don't imply a fabricated time.
      console.warn(
        JSON.stringify({
          event: 'worker.lease.expired',
          taskId: job.id,
          lease_until: job.lease_until?.toISOString() ?? null,
          last_successful_heartbeat_at: null,
          recovery: canRetry ? 'requeued' : 'interrupted',
        }),
      );
      if (job.document.role === 'reproducer') {
        await client.query(
          `UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||$2::jsonb WHERE id=$1`,
          [
            job.id,
            {
              failure: {
                code: 'LEASE_EXPIRED',
                detail: '租约丢失，任务未完成',
              },
            },
          ],
        );
      }
      await client.query(
        "UPDATE jobs SET status=$2,worker_id=NULL,lease_until=NULL,started_at=CASE WHEN $2='queued' THEN NULL ELSE started_at END,finished_at=CASE WHEN $2='queued' THEN NULL ELSE clock_timestamp() END WHERE id=$1",
        [job.id, canRetry ? 'queued' : 'interrupted'],
      );
      await client.query(
        "UPDATE action_intents SET outcome='unknown', execution_state='completed' WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND outcome='pending'",
        [scope.projectId, job.run_id, job.id],
      );
      if (isAdmin) {
        await client.query(
          `UPDATE auth_otp_challenges SET status='expired',
           ciphertext=NULL,nonce=NULL,auth_tag=NULL,key_version=NULL
           WHERE task_id=$1 AND project_id=$2 AND status IN ('pending','submitted')`,
          [job.id, scope.projectId],
        );
        await reconcileExpiredOtpInputs(
          client,
          scope.projectId,
          job.run_id,
          job.id,
        );
        await client.query(
          "UPDATE auth_execution_sessions SET status='ended', ended_at=clock_timestamp(), end_reason='interrupted' WHERE task_id=$1 AND project_id=$2 AND status IN ('allocated','active')",
          [job.id, scope.projectId],
        );
        await client.query(
          "UPDATE auth_profile_run_locks SET status='released', released_at=clock_timestamp(), release_reason='interrupted' WHERE run_id=$1 AND phase='initializing' AND status='held'",
          [job.run_id],
        );
      }
      await client.query(
        "UPDATE case_attempts SET status='interrupted',finished_at=clock_timestamp() WHERE project_id=$1 AND run_id=$2 AND case_id=$4 AND task_id=$3 AND status IN ('queued','running')",
        [scope.projectId, job.run_id, job.id, job.case_id],
      );
      // Unknown model/action reservations are charged conservatively, not released as zero.
      const reservations = await client.query<{
        id: string;
        run_id: string;
        reserved: Record<string, number>;
      }>(
        "SELECT id,run_id,reserved FROM budget_reservations WHERE project_id=$1 AND task_id=$2 AND status='reserved' FOR UPDATE",
        [scope.projectId, job.id],
      );
      for (const reservation of reservations.rows) {
        const budget = (
          await client.query<{
            used: Record<string, number>;
            reserved: Record<string, number>;
          }>(
            'SELECT used,reserved FROM run_budgets WHERE run_id=$1 FOR UPDATE',
            [reservation.run_id],
          )
        ).rows[0]!;
        for (const [key, value] of Object.entries(reservation.reserved)) {
          budget.used[key] = (budget.used[key] ?? 0) + value;
          budget.reserved[key] = Math.max(
            0,
            (budget.reserved[key] ?? 0) - value,
          );
        }
        await client.query(
          'UPDATE run_budgets SET used=$2,reserved=$3 WHERE run_id=$1',
          [reservation.run_id, budget.used, budget.reserved],
        );
        await client.query(
          "UPDATE budget_reservations SET status='unknown',charged=reserved WHERE id=$1",
          [reservation.id],
        );
      }
      await client.query(
        'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2',
        [job.id, job.fencing_token],
      );
      await client.query(
        "INSERT INTO audit_log(project_id,actor_id,action,object_id,result) VALUES($1,actor_id(),'lease.expired',$2,$3)",
        [scope.projectId, job.id, canRetry ? 'requeued' : 'interrupted'],
      );
      if (canRetry) requeued++;
      else interrupted++;
    }
    return { requeued, interrupted };
  }
  async resolveAuth(
    scope: WorkerScope,
    proof: LeaseProof,
    authProfileId: string,
    authProfileVersion: number,
    vault: SecretVault,
  ): Promise<CredentialMaterial> {
    return this.db.worker(scope, async (client) => {
      const job = await currentLease(client, scope, proof);
      if (isLocalRecovery(job)) throw new StorageError('SCOPE_CHANGED');
      const row = (
        await client.query<{
          document: { mode: CredentialMaterial['mode'] };
          secret_id: string | null;
          secret_version: number | null;
        }>(
          'SELECT v.document,v.secret_id,v.secret_version FROM auth_profiles p JOIN auth_profile_versions v ON v.auth_profile_id=p.id AND v.project_id=p.project_id JOIN runs r ON r.project_id=p.project_id AND r.auth_profile_id=p.id AND r.auth_profile_version=v.version WHERE p.project_id=$1 AND p.id=$2 AND v.version=$3 AND r.id=$4 AND NOT p.revoked',
          [scope.projectId, authProfileId, authProfileVersion, job.run_id],
        )
      ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      let material = {};
      // An approved anonymous policy needs no credentials, including unused
      // secrets attached to a historical none profile.
      if (row.document.mode !== 'none' && row.secret_id) {
        const secret = (
          await client.query<{
            ciphertext: Buffer;
            nonce: Buffer;
            auth_tag: Buffer;
            key_version: number;
            purpose: string;
          }>(
            'SELECT v.ciphertext,v.nonce,v.auth_tag,v.key_version,s.purpose FROM secret_versions v JOIN secrets s ON s.id=v.secret_id AND s.project_id=v.project_id WHERE v.project_id=$1 AND v.secret_id=$2 AND v.version=$3 AND NOT s.revoked',
            [scope.projectId, row.secret_id, row.secret_version],
          )
        ).rows[0];
        if (!secret) throw new StorageError('AUTH_FAILED');
        material = JSON.parse(
          vault.decrypt(
            {
              ciphertext: secret.ciphertext,
              nonce: secret.nonce,
              authTag: secret.auth_tag,
              keyVersion: secret.key_version,
            },
            {
              projectId: scope.projectId,
              secretId: row.secret_id,
              purpose: secret.purpose,
            },
          ),
        );
      }
      return parseContract('CredentialMaterial', {
        mode: row.document.mode,
        material,
        expiresAt: job.lease_until!.toISOString(),
      });
    });
  }
}
