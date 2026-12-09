import type { PoolClient } from 'pg';
import { parseContract, type Run } from '@localqa/contracts';
import { TERMINAL } from '@localqa/domain';
import type { CallRecord, GatewayProfile } from '@localqa/model-gateway';
import {
  appendEvent,
  reconcileExpiredOtpInputs,
  RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS,
  type LeaseProof,
  type WorkerScope,
} from '@localqa/storage';
import { isRunStopping, type Coordinator, type JobRow } from './core.js';

/**
 * The only code that counts toward a profile breaker: an HTTP 5xx from the
 * provider or a connection that failed. Rate limits and timeouts do not.
 */
export const MODEL_OUTAGE_ERROR_CODE = 'SERVICE_UNAVAILABLE';

/** Consecutive provider outages on a profile before its breaker opens. */
export const CIRCUIT_FAILURE_THRESHOLD = 3;

/** Cooldown (seconds) per trip, capped at 5 minutes. */
export const CIRCUIT_COOLDOWN_SECONDS = [60, 120, 300] as const;

/** A half-open probe holds its slot for the call deadline plus this margin. */
export const PROBE_LEASE_MARGIN_SECONDS = 30;

/** Backoff (seconds) of a deferred task when the cooldown is already over. */
export const TASK_OUTAGE_DEFER_BACKOFF_SECONDS = [15, 30, 60] as const;

/** A finalizer waits at most this often before the deterministic summary. */
export const MAX_FINALIZER_OUTAGE_DEFERRALS = 2;

/** What the provider answered during one logical model call. */
export interface CircuitObservation {
  attempts: number;
  alive: boolean;
  lastOutage: boolean;
  lastHttpStatus: number | null;
}

export function newCircuitObservation(): CircuitObservation {
  return { attempts: 0, alive: false, lastOutage: false, lastHttpStatus: null };
}

export function observeProviderResponse(
  observation: CircuitObservation,
  httpStatus: number,
  errorCode: string | null = null,
): void {
  observation.attempts += 1;
  observation.lastHttpStatus = httpStatus;
  observation.alive =
    errorCode === null &&
    ((httpStatus >= 200 && httpStatus < 300) ||
      (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 429));
  observation.lastOutage =
    errorCode === MODEL_OUTAGE_ERROR_CODE || httpStatus >= 500;
}

/** A send that threw: only a failed connection (not timeout/cancel) counts. */
export function observeProviderFailure(
  observation: CircuitObservation,
  code: string,
): void {
  observation.attempts += 1;
  observation.lastHttpStatus = null;
  observation.alive = false;
  observation.lastOutage = code === MODEL_OUTAGE_ERROR_CODE;
}

export type CircuitVerdict = 'alive' | 'outage' | 'none';

export function circuitVerdict(
  record: Pick<CallRecord, 'errorCode'>,
  observation: CircuitObservation,
): CircuitVerdict {
  if (observation.lastOutage && record.errorCode === MODEL_OUTAGE_ERROR_CODE)
    return 'outage';
  if (observation.alive) return 'alive';
  return 'none';
}

export interface CircuitAdmission {
  allowed: boolean;
  /** This task holds the half-open probe slot for the coming call. */
  probe: boolean;
  /** Database time at which this logical call was admitted. */
  admittedAt: Date;
}

/**
 * Whether `taskId` may call `profileId` now. After the cooldown, the first
 * caller takes the single half-open probe slot for the call deadline plus a
 * margin; a concurrent caller waits on the row lock and then sees the slot
 * taken.
 */
export async function checkModelCircuitAdmission(
  client: PoolClient,
  profileId: string,
  taskId: string,
  probeLeaseSeconds: number,
): Promise<CircuitAdmission> {
  const row = (
    await client.query<{
      state: 'closed' | 'open' | 'half_open' | null;
      cooling: boolean | null;
      probed_by_other: boolean | null;
      admitted_at: Date;
    }>(
      `SELECT clock_timestamp() AS admitted_at,b.state,
         (b.cooldown_until IS NOT NULL AND b.cooldown_until > clock_timestamp()) AS cooling,
         (b.probe_lease_until IS NOT NULL AND b.probe_lease_until > clock_timestamp()
           AND b.probe_task_id IS DISTINCT FROM $2::uuid) AS probed_by_other
       FROM (SELECT 1) admission
       LEFT JOIN model_profile_circuit_breakers b ON b.profile_id=$1::uuid`,
      [profileId, taskId],
    )
  ).rows[0];
  // A LEFT JOIN from the one-row admission seed always returns a database
  // timestamp in PostgreSQL. The fallback only accommodates minimal query
  // doubles that do not model the seed row.
  const admittedAt = row?.admitted_at ?? new Date();
  const admission = (allowed: boolean, probe: boolean): CircuitAdmission => ({
    allowed,
    probe,
    admittedAt,
  });
  if (!row || row.state === null || row.state === 'closed')
    return admission(true, false);
  if (row.cooling || row.probed_by_other) return admission(false, false);
  const acquired = await client.query(
    `UPDATE model_profile_circuit_breakers
     SET state='half_open',probe_task_id=$2::uuid,
       probe_lease_until=clock_timestamp()+$3::integer*interval '1 second',
       updated_at=clock_timestamp()
     WHERE profile_id=$1::uuid AND state <> 'closed'
       AND (cooldown_until IS NULL OR cooldown_until <= clock_timestamp())
       AND (probe_lease_until IS NULL OR probe_lease_until <= clock_timestamp()
         OR probe_task_id = $2::uuid)
     RETURNING profile_id`,
    [profileId, taskId, Math.max(1, Math.ceil(probeLeaseSeconds))],
  );
  return acquired.rowCount ? admission(true, true) : admission(false, false);
}

/** The record of a call the breaker refused without contacting the provider. */
export function circuitBlockedRecord(input: {
  method: CallRecord['method'];
  profile: GatewayProfile;
  adapterVersion: string;
  promptVersion: string;
  role: string;
  purpose: string;
}): CallRecord {
  return {
    method: input.method,
    profileId: input.profile.id,
    profileVersion: input.profile.version,
    modelId: input.profile.configuredModelId,
    reportedModelId: null,
    adapterVersion: input.adapterVersion,
    promptVersion: input.promptVersion,
    role: input.role,
    purpose: input.purpose,
    latencyMs: 0,
    requestResult: 'unavailable',
    usageSource: 'unknown',
    inputTokens: null,
    outputTokens: null,
    requests: 0,
    fallbackUsed: false,
    fallbackDenied: false,
    repairCount: 0,
    providerCalls: 0,
    authorization: input.profile.encryptedApiKey ? 'set' : 'unset',
    rawOutput: '',
    outboundRedacted: '',
    data: null,
    errorCode: MODEL_OUTAGE_ERROR_CODE,
    assessment: null,
    attemptedModelIds: [],
  };
}

/**
 * The provider answered: clear the failure streak, close the breaker and end
 * the outage waits of runs held by it. A no-op statement while the breaker is
 * clean, so it also resets a streak that calls admitted earlier saw. Calls
 * admitted before the current open trip cannot close it; a half-open result
 * must own the current probe slot and postdate the open timestamp.
 */
export async function markModelCircuitAlive(
  client: PoolClient,
  input: {
    projectId: string;
    runId: string;
    taskId: string;
    profileId: string;
    probe: boolean;
    admittedAt: Date;
  },
): Promise<void> {
  const closed = (
    await client.query<{ previous_state: string; previous_trip_count: number }>(
      `WITH previous AS (
         SELECT profile_id,state,trip_count FROM model_profile_circuit_breakers
         WHERE profile_id=$1::uuid AND (state <> 'closed' OR consecutive_failures > 0)
           AND (
             state='closed' OR (
               state='half_open' AND probe_task_id=$3::uuid AND $4::boolean
               AND opened_at IS NOT NULL AND $5::timestamptz > opened_at
             )
           )
         FOR UPDATE
       ), closed AS (
         UPDATE model_profile_circuit_breakers b
         SET state='closed',consecutive_failures=0,trip_count=0,opened_at=NULL,
           cooldown_until=NULL,probe_task_id=NULL,probe_lease_until=NULL,
           last_error_code=NULL,last_http_status=NULL,updated_at=clock_timestamp()
         FROM previous p WHERE b.profile_id=p.profile_id
         RETURNING p.state AS previous_state,p.trip_count AS previous_trip_count
       ), ended AS (
         UPDATE run_model_outage_waits w
         SET waited_seconds=LEAST($2::integer,
               w.waited_seconds + GREATEST(0, floor(extract(epoch FROM clock_timestamp()-w.waiting_since)))::integer),
           waiting_since=NULL,exhausted_at=NULL,updated_at=clock_timestamp()
         WHERE w.profile_id=$1::uuid AND w.waiting_since IS NOT NULL
           AND EXISTS (SELECT 1 FROM closed WHERE previous_state <> 'closed')
         RETURNING 1
       )
       SELECT previous_state,previous_trip_count FROM closed`,
      [
        input.profileId,
        RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS,
        input.taskId,
        input.probe,
        input.admittedAt,
      ],
    )
  ).rows[0];
  if (closed && closed.previous_state !== 'closed')
    await client.query(
      "INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at) VALUES($1,actor_id(),'model.circuit.closed',$2,'ok',$3,clock_timestamp())",
      [
        input.projectId,
        input.runId,
        {
          profileId: input.profileId,
          previousState: closed.previous_state,
          previousTripCount: Number(closed.previous_trip_count),
          taskId: input.taskId,
        },
      ],
    );
}

/** The probe ended without evidence either way: free the slot, keep the state. */
export async function releaseModelCircuitProbe(
  client: PoolClient,
  profileId: string,
  taskId: string,
): Promise<void> {
  await client.query(
    'UPDATE model_profile_circuit_breakers SET probe_task_id=NULL,probe_lease_until=NULL,updated_at=clock_timestamp() WHERE profile_id=$1::uuid AND probe_task_id=$2::uuid',
    [profileId, taskId],
  );
}

/**
 * Counts one provider outage in its own short transaction. The breaker opens
 * at the threshold, after a failed half-open probe, or on a failure after the
 * cooldown; a failure inside a live cooldown only extends the streak.
 */
export async function recordModelCircuitOutage(
  coordinator: Pick<Coordinator, 'tx'>,
  input: {
    projectId: string;
    runId: string;
    taskId: string;
    profileId: string;
    httpStatus: number | null;
  },
): Promise<void> {
  try {
    await coordinator.tx(async (client) => {
      await client.query(
        'INSERT INTO model_profile_circuit_breakers(profile_id) VALUES($1::uuid) ON CONFLICT (profile_id) DO NOTHING',
        [input.profileId],
      );
      const existing = (
        await client.query<{
          state: 'closed' | 'open' | 'half_open';
          consecutive_failures: number;
          trip_count: number;
          cooling: boolean;
        }>(
          `SELECT state,consecutive_failures,trip_count,
             (cooldown_until IS NOT NULL AND cooldown_until > clock_timestamp()) AS cooling
           FROM model_profile_circuit_breakers WHERE profile_id=$1::uuid FOR UPDATE`,
          [input.profileId],
        )
      ).rows[0];
      if (!existing) return;
      const failures = Number(existing.consecutive_failures) + 1;
      if (
        (existing.state === 'open' && existing.cooling) ||
        (existing.state === 'closed' && failures < CIRCUIT_FAILURE_THRESHOLD)
      ) {
        await client.query(
          'UPDATE model_profile_circuit_breakers SET consecutive_failures=$2,last_error_code=$3,last_http_status=$4,updated_at=clock_timestamp() WHERE profile_id=$1::uuid',
          [
            input.profileId,
            failures,
            MODEL_OUTAGE_ERROR_CODE,
            input.httpStatus,
          ],
        );
        return;
      }
      const tripCount = Number(existing.trip_count) + 1;
      const cooldownSeconds =
        CIRCUIT_COOLDOWN_SECONDS[
          Math.min(tripCount, CIRCUIT_COOLDOWN_SECONDS.length) - 1
        ]!;
      await client.query(
        `UPDATE model_profile_circuit_breakers
         SET state='open',consecutive_failures=$2,trip_count=$3,
           opened_at=clock_timestamp(),
           cooldown_until=clock_timestamp()+$4::integer*interval '1 second',
           probe_task_id=NULL,probe_lease_until=NULL,
           last_error_code=$5,last_http_status=$6,updated_at=clock_timestamp()
         WHERE profile_id=$1::uuid`,
        [
          input.profileId,
          failures,
          tripCount,
          cooldownSeconds,
          MODEL_OUTAGE_ERROR_CODE,
          input.httpStatus,
        ],
      );
      await client.query(
        "INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at) VALUES($1,actor_id(),'model.circuit.opened',$2,'ok',$3,clock_timestamp())",
        [
          input.projectId,
          input.runId,
          {
            profileId: input.profileId,
            previousState: existing.state,
            tripCount,
            consecutiveFailures: failures,
            cooldownSeconds,
            httpStatus: input.httpStatus,
            taskId: input.taskId,
          },
        ],
      );
    });
  } catch (error) {
    // Breaker bookkeeping never fails the model call itself. Constant codes only.
    console.warn(
      JSON.stringify({
        event: 'model.circuit.record_failed',
        code:
          typeof error === 'object' && error !== null && 'code' in error
            ? String(error.code)
            : 'UNKNOWN',
      }),
    );
  }
}

type FrozenModels = Record<string, { profileId?: string } | undefined>;

/** Profiles a task of this role calls: its binding, plus assertion for cases. */
function profilesForRole(models: FrozenModels, role: string): string[] {
  const binding =
    role === 'explorer' || role === 'executor' || role === 'reproducer'
      ? role
      : 'coordinator';
  const ids = [models[binding]?.profileId];
  if (role === 'executor' || role === 'reproducer')
    ids.push(models['assertion']?.profileId);
  return [...new Set(ids.filter((id): id is string => typeof id === 'string'))];
}

/**
 * Ends everything a leased task holds (OTP challenges, pending intents and
 * their steps, auth sessions and locks, budget reservations, slots, model
 * requests and the lease) so the same job can be claimed again later. The
 * caller requeues the job row itself in the same transaction.
 */
export async function releaseTaskForRequeue(
  coordinator: Coordinator,
  client: PoolClient,
  run: Run,
  job: JobRow,
  options: { stepSummary: string; releaseRunInitializingLocks: boolean },
): Promise<void> {
  // Settle active runtime up to this moment before pausing the job.
  await coordinator.pulse(client, run.projectId, run.id);

  await client.query(
    `UPDATE auth_otp_challenges SET status='expired',
     ciphertext=NULL,nonce=NULL,auth_tag=NULL,key_version=NULL
     WHERE project_id=$1 AND task_id=$2 AND status IN ('pending','submitted')`,
    [run.projectId, job.id],
  );
  await reconcileExpiredOtpInputs(client, run.projectId, run.id, job.id);

  await client.query(
    "UPDATE action_intents SET outcome='cancelled', execution_state='completed' WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND outcome='pending'",
    [run.projectId, run.id, job.id],
  );
  const cancelledSteps = (
    await client.query<{ document: unknown }>(
      "UPDATE steps s SET document=s.document||$3::jsonb FROM action_intents i WHERE s.project_id=$1 AND s.run_id=$4 AND s.task_id=$2 AND i.project_id=s.project_id AND i.run_id=s.run_id AND i.task_id=s.task_id AND s.action_id=i.id AND i.outcome='cancelled' AND s.document->>'status'='running' RETURNING s.document",
      [
        run.projectId,
        job.id,
        JSON.stringify({
          status: 'cancelled',
          finishedAt: new Date().toISOString(),
          summary: options.stepSummary,
        }),
        run.id,
      ],
    )
  ).rows;
  for (const row of cancelledSteps) {
    await appendEvent(
      client,
      run.projectId,
      run.id,
      'step.recorded',
      parseContract('Step', row.document),
    );
  }

  await client.query(
    "UPDATE auth_execution_sessions SET status='ended', ended_at=clock_timestamp(), end_reason='interrupted' WHERE project_id=$1 AND task_id=$2 AND status IN ('allocated','active')",
    [run.projectId, job.id],
  );
  if (options.releaseRunInitializingLocks) {
    await client.query(
      "UPDATE auth_profile_run_locks SET status='released', released_at=clock_timestamp(), release_reason='interrupted' WHERE project_id=$1 AND run_id=$2 AND phase='initializing' AND status='held'",
      [run.projectId, run.id],
    );
  }
  if (coordinator.authExecution?.endTaskSignIn) {
    await coordinator.authExecution.endTaskSignIn(
      client,
      run.projectId,
      job.id,
      'interrupted',
    );
  }

  const pendingReservations = (
    await client.query<{
      id: string;
      kind: string;
      reserved: Record<string, number>;
    }>(
      "SELECT id,kind,reserved FROM budget_reservations WHERE project_id=$1 AND task_id=$2 AND status='reserved' FOR UPDATE",
      [run.projectId, job.id],
    )
  ).rows;
  for (const reservation of pendingReservations) {
    if (reservation.kind === 'concurrency') {
      await coordinator.releaseSlots(client, run.projectId, job.id);
      continue;
    }
    if (reservation.kind === 'reproduction') continue;
    const budget = (
      await client.query<{
        used: Record<string, number>;
        reserved: Record<string, number>;
      }>('SELECT * FROM run_budgets WHERE run_id=$1 FOR UPDATE', [run.id])
    ).rows[0];
    if (budget) {
      for (const [key, value] of Object.entries(reservation.reserved)) {
        budget.used[key] = (budget.used[key] ?? 0) + Number(value);
        budget.reserved[key] = Math.max(
          0,
          (budget.reserved[key] ?? 0) - Number(value),
        );
      }
      await client.query(
        'UPDATE run_budgets SET used=$2,reserved=$3 WHERE run_id=$1',
        [run.id, budget.used, budget.reserved],
      );
    }
    await client.query(
      "UPDATE budget_reservations SET status='unknown',charged=reserved WHERE id=$1",
      [reservation.id],
    );
  }
  await coordinator.releaseSlots(client, run.projectId, job.id);

  await client.query(
    "UPDATE model_requests SET status='unknown',redacted_diagnostic=redacted_diagnostic||'{\"usageSource\":\"unknown\"}'::jsonb WHERE project_id=$1 AND task_id=$2 AND status='reserved'",
    [run.projectId, job.id],
  );
  await client.query(
    'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND released_at IS NULL',
    [job.id],
  );
}

/**
 * Start a run's outage wait only while `profileId`'s breaker is not closed.
 * The atomic SQL guard prevents a concurrent close from leaving an orphan
 * waiting_since row.
 */
export async function startRunModelOutageWait(
  client: PoolClient,
  input: {
    projectId: string;
    runId: string;
    profileId: string;
    waitLimitSeconds?: number;
  },
): Promise<boolean> {
  const limit = input.waitLimitSeconds ?? RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS;
  const written = await client.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,updated_at)
     SELECT $1::uuid,$2::uuid,b.profile_id,clock_timestamp(),
       clock_timestamp()+$4::integer*interval '1 second',clock_timestamp()
     FROM model_profile_circuit_breakers b
     WHERE b.profile_id=$3::uuid AND b.state <> 'closed'
     ON CONFLICT (run_id) DO UPDATE SET
       profile_id=EXCLUDED.profile_id,
       waiting_since=EXCLUDED.waiting_since,
       exhausted_at=EXCLUDED.waiting_since
         + GREATEST(0, $4::integer - run_model_outage_waits.waited_seconds) * interval '1 second',
       updated_at=EXCLUDED.updated_at
     WHERE run_model_outage_waits.waiting_since IS NULL
       AND EXISTS (
         SELECT 1 FROM model_profile_circuit_breakers cb
         WHERE cb.profile_id=EXCLUDED.profile_id AND cb.state <> 'closed'
       )`,
    [input.projectId, input.runId, input.profileId, limit],
  );
  return (written.rowCount ?? 0) > 0;
}

/**
 * Pauses a leased task only after a provider outage is confirmed (its model's
 * breaker is open or half-open), requeuing it behind the cooldown and freeing
 * its lease and slot. Returns false, for the ordinary failure path, when the
 * breaker is closed (a single 503), the task may have written, the run is
 * stopping, the finalizer already waited, or the run's outage wait allowance
 * (RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS, kept in run_model_outage_waits) is
 * spent. A plan task requeued here keeps its job, so it does not count toward
 * PLAN_ATTEMPT_LIMIT.
 */
export async function deferTaskForModelOutage(
  coordinator: Coordinator,
  scope: WorkerScope,
  proof: LeaseProof,
  failure: { code: string; outcome?: string },
): Promise<boolean> {
  if (failure.code !== MODEL_OUTAGE_ERROR_CODE) return false;
  const deferred = await coordinator.tx(async (client) => {
    let job;
    let run;
    try {
      ({ job, run } = await coordinator.validateLease(
        client,
        scope,
        proof,
        true,
      ));
    } catch {
      return false;
    }
    if (
      TERMINAL.has(run.status) ||
      run.status === 'cancelling' ||
      isRunStopping(run.terminationReason) ||
      run.budgetUsed.activeSeconds >=
        run.effectiveConfig.budget.maxActiveSeconds
    )
      return false;
    if (
      job.document.summary === 'preflight' ||
      job.document.summary === 'recover'
    )
      return false;
    const profiles = profilesForRole(
      run.effectiveConfig.models as unknown as FrozenModels,
      job.role,
    );
    if (profiles.length === 0) return false;
    // A plain read: the breaker row is never locked under this transaction.
    const breaker = (
      await client.query<{
        profile_id: string;
        cooldown_until: Date | string | null;
      }>(
        `SELECT profile_id,cooldown_until FROM model_profile_circuit_breakers
         WHERE profile_id = ANY($1::uuid[]) AND state <> 'closed'
         ORDER BY cooldown_until DESC NULLS LAST LIMIT 1`,
        [profiles],
      )
    ).rows[0];
    if (!breaker) return false;

    // Never replay a browser task from the beginning once a business write
    // intent has been recorded under its task_id.
    const writeIntent = await client.query(
      `SELECT 1 FROM action_intents
       WHERE project_id=$1 AND run_id=$2 AND task_id=$3
         AND business_write_kind IS NOT NULL AND auth_session_id IS NULL
       LIMIT 1`,
      [scope.projectId, run.id, job.id],
    );
    if ((writeIntent.rowCount ?? writeIntent.rows.length) > 0) return false;

    const prior = job.result?.['modelOutageWait'] as
      { deferCount?: unknown } | undefined;
    const prevDeferCount =
      typeof prior?.deferCount === 'number' &&
      Number.isSafeInteger(prior.deferCount) &&
      prior.deferCount >= 0
        ? prior.deferCount
        : 0;
    if (
      job.role === 'finalizer' &&
      prevDeferCount >= MAX_FINALIZER_OUTAGE_DEFERRALS
    )
      return false;

    const wait = (
      await client.query<{ spent: boolean }>(
        `SELECT (waited_seconds >= $2::integer
           OR (waiting_since IS NOT NULL AND exhausted_at <= clock_timestamp())) AS spent
         FROM run_model_outage_waits WHERE run_id=$1 FOR UPDATE`,
        [run.id, RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS],
      )
    ).rows[0];
    if (wait?.spent) return false;

    const deferCount = prevDeferCount + 1;
    const backoffSeconds =
      TASK_OUTAGE_DEFER_BACKOFF_SECONDS[
        Math.min(deferCount, TASK_OUTAGE_DEFER_BACKOFF_SECONDS.length) - 1
      ] ?? 60;

    await releaseTaskForRequeue(coordinator, client, run, job, {
      stepSummary: 'Task paused due to model provider outage',
      releaseRunInitializingLocks: job.role !== 'reproducer',
    });

    // The run's outage wait starts now unless it is already running or the
    // breaker closed concurrently; the breaker closing ends it
    // (markModelCircuitAlive).
    await startRunModelOutageWait(client, {
      projectId: run.projectId,
      runId: run.id,
      profileId: breaker.profile_id,
    });

    // Keep any in-progress case_attempt row in status='running' so re-claiming
    // this task_id reuses the attempt without burning attempt_number.
    const requeued = (
      await client.query<{ available_at: Date | string }>(
        `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
           available_at=GREATEST(clock_timestamp()+$3::integer*interval '1 second',
             COALESCE((SELECT cooldown_until FROM model_profile_circuit_breakers
               WHERE profile_id=$4::uuid), clock_timestamp())),
           result=COALESCE(result,'{}'::jsonb)||$2::jsonb
         WHERE id=$1 RETURNING available_at`,
        [
          job.id,
          JSON.stringify({
            modelOutageWait: { deferCount, lastCode: failure.code },
          }),
          backoffSeconds,
          breaker.profile_id,
        ],
      )
    ).rows[0];

    // Sample again with the job queued so the wait does not burn activeSeconds.
    await coordinator.pulse(client, run.projectId, run.id);

    await appendEvent(client, run.projectId, run.id, 'task.updated', {
      ...job.document,
      status: 'queued',
    });
    await client.query(
      "INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at) VALUES($1,actor_id(),'model.outage.deferred',$2,'ok',$3,clock_timestamp())",
      [
        run.projectId,
        run.id,
        {
          taskId: job.id,
          role: job.role,
          profileId: breaker.profile_id,
          deferCount,
          availableAt:
            requeued?.available_at instanceof Date
              ? requeued.available_at.toISOString()
              : String(requeued?.available_at ?? ''),
          reasonCode: failure.code,
        },
      ],
    );
    return true;
  });
  if (deferred)
    // A probe slot held by this task ends with it, in its own short statement.
    await coordinator
      .tx((client) =>
        client.query(
          'UPDATE model_profile_circuit_breakers SET probe_task_id=NULL,probe_lease_until=NULL,updated_at=clock_timestamp() WHERE probe_task_id=$1::uuid',
          [proof.taskId],
        ),
      )
      .catch(() => {});
  return deferred;
}
