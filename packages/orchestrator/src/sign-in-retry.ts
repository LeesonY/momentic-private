import { TERMINAL } from '@localqa/domain';
import {
  appendEvent,
  type LeaseProof,
  type WorkerScope,
} from '@localqa/storage';
import { signInKind } from './auth-execution.js';
import { isRunStopping, type Coordinator } from './core.js';
import { releaseTaskForRequeue } from './model-circuit.js';

/**
 * Task-local sign-in failures that say nothing about the credentials: the
 * sign-in agent's model call timed out, the provider was unavailable or rate
 * limited, or another task held the account's in-flight sign-in.
 */
export const SIGN_IN_RETRY_CODES: ReadonlySet<string> = new Set([
  'MODEL_TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'RATE_LIMITED',
]);

/** Waits (seconds) before sign-in attempts 2, 3 and 4 after a provider failure. */
export const SIGN_IN_RETRY_DELAYS_SECONDS = [20, 60, 180] as const;

/** Another task holds the account's in-flight sign-in: look again after this. */
export const SIGN_IN_CONTENTION_RETRY_SECONDS = 15;

/** How long one task keeps waiting for other tasks' sign-ins to finish. */
export const SIGN_IN_CONTENTION_WAIT_LIMIT_SECONDS = 600;

interface SignInRetryState {
  providerRetries: number;
  contentionSince: string | null;
  lastCode: string;
}

function retryState(value: unknown): SignInRetryState {
  const state =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const retries = state['providerRetries'];
  const since = state['contentionSince'];
  return {
    providerRetries:
      typeof retries === 'number' &&
      Number.isSafeInteger(retries) &&
      retries >= 0
        ? retries
        : 0,
    contentionSince: typeof since === 'string' ? since : null,
    lastCode: typeof state['lastCode'] === 'string' ? state['lastCode'] : '',
  };
}

/**
 * Requeues a session executor/explorer whose task-local sign-in stopped on a
 * transient failure before any credential was submitted, instead of ending
 * the case as blocked. The same job (and case attempt) is claimed again after
 * a backoff, with its lease, slot and auth session released here.
 *
 * Refused (false: the ordinary blocked report follows) when the run is
 * stopping, the task is not a self sign-in, any submit_auth intent or business
 * action was recorded under the task (an unknown login outcome is never
 * replayed: it could count against the account), the profile version's
 * credential breaker is open, or the bounded allowance is spent: at most
 * three provider-failure retries (20 s, 60 s, 180 s), and at most
 * SIGN_IN_CONTENTION_WAIT_LIMIT_SECONDS of waiting for another task's
 * in-flight sign-in (an allocation refused before any session was created).
 */
export async function deferTaskForSignInRetry(
  coordinator: Coordinator,
  scope: WorkerScope,
  proof: LeaseProof,
  failure: { code: string },
): Promise<boolean> {
  if (!SIGN_IN_RETRY_CODES.has(failure.code)) return false;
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
    if (job.role !== 'executor' && job.role !== 'explorer') return false;
    if ((await signInKind(coordinator, client, job, run)) !== 'self')
      return false;

    // Once a submit was issued the login outcome is unknown: never replay it.
    // Business actions mean the task was already past its sign-in.
    const acted = await client.query(
      `SELECT 1 FROM action_intents
       WHERE project_id=$1 AND run_id=$2 AND task_id=$3
         AND (auth_session_id IS NULL OR tool_call->>'name'='submit_auth')
       LIMIT 1`,
      [scope.projectId, run.id, job.id],
    );
    if ((acted.rowCount ?? acted.rows.length) > 0) return false;

    const breaker = await client.query(
      `SELECT 1 FROM runs r
       JOIN auth_profiles p ON p.project_id=r.project_id AND p.id=r.auth_profile_id
       JOIN auth_profile_login_breakers b ON b.project_id=p.project_id
         AND b.auth_profile_id=p.id AND b.auth_profile_version=p.version
       WHERE r.project_id=$1 AND r.id=$2
       LIMIT 1`,
      [scope.projectId, run.id],
    );
    if ((breaker.rowCount ?? breaker.rows.length) > 0) return false;

    // An allocation refused for another task's in-flight sign-in rolls back
    // before this attempt's auth session exists.
    const attempt = await client.query(
      `SELECT 1 FROM auth_execution_sessions
       WHERE project_id=$1 AND task_id=$2 AND fencing_token=$3
       LIMIT 1`,
      [scope.projectId, job.id, proof.fencingToken],
    );
    const contention =
      failure.code === 'RATE_LIMITED' &&
      (attempt.rowCount ?? attempt.rows.length) === 0;
    const prior = retryState(job.result?.['signInRetry']);
    let delaySeconds: number;
    let next: SignInRetryState;
    if (contention) {
      const window = (
        await client.query<{ since: string; open: boolean }>(
          `SELECT COALESCE($1::timestamptz, clock_timestamp())::text AS since,
             COALESCE($1::timestamptz, clock_timestamp())
               + make_interval(secs => $2::integer) > clock_timestamp() AS open`,
          [prior.contentionSince, SIGN_IN_CONTENTION_WAIT_LIMIT_SECONDS],
        )
      ).rows[0];
      if (!window?.open) return false;
      delaySeconds = SIGN_IN_CONTENTION_RETRY_SECONDS;
      next = {
        ...prior,
        contentionSince: window.since,
        lastCode: failure.code,
      };
    } else {
      const delay = SIGN_IN_RETRY_DELAYS_SECONDS[prior.providerRetries];
      if (delay === undefined) return false;
      delaySeconds = delay;
      next = {
        ...prior,
        providerRetries: prior.providerRetries + 1,
        lastCode: failure.code,
      };
    }

    await releaseTaskForRequeue(coordinator, client, run, job, {
      stepSummary: 'Task paused: sign-in will be retried',
      releaseRunInitializingLocks: false,
    });
    // Keep any in-progress case_attempt row in status='running' so re-claiming
    // this task_id reuses the attempt without burning attempt_number.
    const requeued = (
      await client.query<{ available_at: Date | string }>(
        `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
           available_at=clock_timestamp()+$3::integer*interval '1 second',
           result=COALESCE(result,'{}'::jsonb)||$2::jsonb
         WHERE id=$1 RETURNING available_at`,
        [job.id, JSON.stringify({ signInRetry: next }), delaySeconds],
      )
    ).rows[0];
    await coordinator.pulse(client, run.projectId, run.id);
    await appendEvent(client, run.projectId, run.id, 'task.updated', {
      ...job.document,
      status: 'queued',
    });
    await client.query(
      "INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at) VALUES($1,actor_id(),'auth.sign_in.retry_scheduled',$2,'ok',$3,clock_timestamp())",
      [
        run.projectId,
        run.id,
        {
          taskId: job.id,
          role: job.role,
          reasonCode: failure.code,
          contention,
          providerRetries: next.providerRetries,
          delaySeconds,
          availableAt:
            requeued?.available_at instanceof Date
              ? requeued.available_at.toISOString()
              : String(requeued?.available_at ?? ''),
        },
      ],
    );
    return true;
  });
  if (deferred)
    // A half-open model probe held by this task ends with it.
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
