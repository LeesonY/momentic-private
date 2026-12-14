import { TERMINAL } from '@localqa/domain';
import { RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS } from '@localqa/contracts';
import {
  appendEvent,
  type LeaseProof,
  type WorkerScope,
} from '@localqa/storage';
import { lockSignInAdmission, signInKind } from './auth-execution.js';
import { isRunStopping, type Coordinator } from './core.js';
import { releaseTaskForRequeue } from './model-circuit.js';

export async function deferTaskForInvalidImportedAuth(
  coordinator: Coordinator,
  scope: WorkerScope,
  proof: LeaseProof,
  input: {
    sessionId: string;
    authStateId: string;
    /** state_superseded: AUTH_FAILED after another task already rejected it. */
    reason: 'login_redirect' | 'http_unauthorized' | 'state_superseded';
    expiryRead?: {
      method: 'GET' | 'HEAD' | 'POST';
      path: string;
      status: 401 | 403;
    };
  },
): Promise<boolean> {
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
      run.executionMode !== 'smoke' ||
      TERMINAL.has(run.status) ||
      run.status === 'cancelling' ||
      isRunStopping(run.terminationReason) ||
      (job.role !== 'explorer' &&
        job.role !== 'executor' &&
        job.role !== 'reproducer') ||
      (await signInKind(coordinator, client, job, run)) !== 'self'
    )
      return false;
    if (input.expiryRead) {
      const recoveryCount = job.result?.['authExpiryReadRetryCount'];
      if (typeof recoveryCount === 'number' && recoveryCount >= 1) return false;
    }
    const prior = job.result?.['sharedAuthStateRetryCount'];
    const retryCount =
      typeof prior === 'number' && Number.isSafeInteger(prior) && prior >= 0
        ? prior
        : 0;
    if (retryCount >= 1) return false;
    // A sibling may already have rejected and replaced the state this task
    // imported (its import is fenced by that). Requeue it once as well, so it
    // signs in by itself or imports the new state instead of being blocked.
    const imported = (
      await client.query<{
        session_ok: boolean;
        state_status: string | null;
        current_state_id: string | null;
        writes: boolean;
      }>(
        `SELECT EXISTS (SELECT 1 FROM auth_execution_sessions s
                  WHERE s.id=$4 AND s.project_id=$1 AND s.run_id=$2
                    AND s.task_id=$3 AND s.fencing_token=$5
                    AND s.purpose='importer' AND s.import_auth_state_id=$6
                ) AS session_ok,
                (SELECT a.status FROM run_auth_states a
                  WHERE a.id=$6 AND a.project_id=$1 AND a.run_id=$2
                ) AS state_status,
                (SELECT c.current_state_id FROM run_auth_scopes c
                  WHERE c.project_id=$1 AND c.run_id=$2
                ) AS current_state_id,
                EXISTS (SELECT 1 FROM action_intents i
                  WHERE i.project_id=$1 AND i.run_id=$2 AND i.task_id=$3
                    AND i.auth_session_id IS NULL
                    AND i.business_write_kind IS NOT NULL
                ) AS writes`,
        [
          scope.projectId,
          run.id,
          proof.taskId,
          input.sessionId,
          proof.fencingToken,
          input.authStateId,
        ],
      )
    ).rows[0];
    if (!imported?.session_ok || imported.writes) return false;
    const superseded =
      imported.state_status !== 'granted' ||
      imported.current_state_id !== input.authStateId;
    if (!superseded) {
      if (input.reason === 'state_superseded') return false;
      try {
        await coordinator.authImportService.invalidateImportedState(
          client,
          scope,
          proof,
          input.sessionId,
          input.authStateId,
          input.reason,
        );
      } catch {
        return false;
      }
    }
    await releaseTaskForRequeue(coordinator, client, run, job, {
      stepSummary:
        'Task paused: shared sign-in state expired and will be recaptured',
      releaseRunInitializingLocks: false,
    });
    await client.query(
      `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
         available_at=clock_timestamp()+15*interval '1 second',
         result=COALESCE(result,'{}'::jsonb)||$3::jsonb
       WHERE project_id=$1 AND id=$2`,
      [
        scope.projectId,
        job.id,
        JSON.stringify({
          sharedAuthStateRetryCount: retryCount + 1,
          ...(input.expiryRead
            ? {
                authExpiryReadRetryCount: 1,
                authExpiryReadFailure: input.expiryRead,
              }
            : {}),
        }),
      ],
    );
    await coordinator.pulse(client, scope.projectId, run.id);
    await appendEvent(client, scope.projectId, run.id, 'task.updated', {
      ...job.document,
      status: 'queued',
    });
    return true;
  });
  return deferred;
}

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

/** Another task holds the account's in-flight sign-in: retry after this base interval. */
export const SIGN_IN_CONTENTION_RETRY_SECONDS = 15;

interface SignInRetryState {
  providerRetries: number;
  contentionSince: string | null;
  lastCode: string;
  source: 'contention' | 'provider' | null;
  queuePosition: number | null;
  contentionAvailableAt: string | null;
  admittedAt: string | null;
}

function retryState(value: unknown): SignInRetryState {
  const state =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const retries = state['providerRetries'];
  const since =
    typeof state['contentionSince'] === 'string' &&
    Number.isFinite(Date.parse(state['contentionSince']))
      ? new Date(Date.parse(state['contentionSince'])).toISOString()
      : null;
  return {
    providerRetries:
      typeof retries === 'number' &&
      Number.isSafeInteger(retries) &&
      retries >= 0
        ? retries
        : 0,
    contentionSince: typeof since === 'string' ? since : null,
    lastCode: typeof state['lastCode'] === 'string' ? state['lastCode'] : '',
    source:
      state['source'] === 'contention' || state['source'] === 'provider'
        ? state['source']
        : null,
    queuePosition:
      typeof state['queuePosition'] === 'number' &&
      Number.isSafeInteger(state['queuePosition']) &&
      state['queuePosition'] > 0
        ? state['queuePosition']
        : null,
    contentionAvailableAt:
      typeof state['contentionAvailableAt'] === 'string'
        ? state['contentionAvailableAt']
        : null,
    admittedAt:
      typeof state['admittedAt'] === 'string' ? state['admittedAt'] : null,
  };
}

/**
 * Requeues a session executor/explorer/reproducer whose task-local sign-in stopped on a
 * transient failure before any credential was submitted, instead of ending
 * the case as blocked. The same job (and case attempt) is claimed again after
 * a backoff, with its lease, slot and auth session released here.
 *
 * Refused (false: the ordinary blocked report follows) when the run is
 * stopping, the task is not a self sign-in, a current-fence submit/business
 * action or any unresolved historical submit is recorded (an unknown login
 * outcome is never replayed), the profile version's credential breaker is open,
 * or the bounded allowance is spent: three provider-failure retries, or
 * RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS of waiting for other tasks' sign-ins. Each
 * wait releases the lease, slot and active-time reservation, and the queue
 * keeps the original contention timestamp.
 * Reproducers are admitted only to that pure-contention path, never to the
 * provider-failure retry budget.
 */
export async function deferTaskForSignInRetry(
  coordinator: Coordinator,
  scope: WorkerScope,
  proof: LeaseProof,
  failure: {
    code: string;
    expiryRead?: {
      method: 'GET' | 'HEAD' | 'POST';
      path: string;
      status: 401 | 403;
    };
  },
): Promise<boolean> {
  const authExpiryRead = failure.code === 'AUTH_EXPIRED';
  if (
    (!SIGN_IN_RETRY_CODES.has(failure.code) && !authExpiryRead) ||
    (authExpiryRead &&
      (!failure.expiryRead ||
        !['GET', 'HEAD', 'POST'].includes(failure.expiryRead.method) ||
        !failure.expiryRead.path.startsWith('/') ||
        /[?#\r\n]/u.test(failure.expiryRead.path) ||
        ![401, 403].includes(failure.expiryRead.status)))
  )
    return false;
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
      job.role !== 'executor' &&
      job.role !== 'explorer' &&
      job.role !== 'reproducer'
    )
      return false;
    if ((await signInKind(coordinator, client, job, run)) !== 'self')
      return false;

    if (!authExpiryRead) {
      // Before initial sign-in, an action or submit means the failure was not
      // a pure pre-credential transient and must not replay the task.
      const acted = await client.query(
        `SELECT 1 FROM action_intents
         WHERE project_id=$1 AND run_id=$2 AND task_id=$3
           AND ((fencing_token=$4
                 AND (auth_session_id IS NULL OR tool_call->>'name'='submit_auth'))
             OR (tool_call->>'name'='submit_auth'
                 AND outcome IN ('pending','unknown')))
         LIMIT 1`,
        [scope.projectId, run.id, job.id, proof.fencingToken],
      );
      if ((acted.rowCount ?? acted.rows.length) > 0) return false;
    }
    if (authExpiryRead) {
      const writes = await client.query(
        `SELECT 1 FROM action_intents
         WHERE project_id=$1 AND run_id=$2 AND task_id=$3
           AND business_write_kind IS NOT NULL
         LIMIT 1`,
        [scope.projectId, run.id, job.id],
      );
      if ((writes.rowCount ?? writes.rows.length) > 0) return false;
      const signedIn = await client.query(
        `SELECT 1 FROM auth_execution_sessions
         WHERE project_id=$1 AND task_id=$2 AND fencing_token=$3
           AND purpose='initializer' AND status='ended' AND end_reason='signed_in'
         LIMIT 1`,
        [scope.projectId, job.id, proof.fencingToken],
      );
      if ((signedIn.rowCount ?? signedIn.rows.length) === 0) return false;
    }

    const breaker = await client.query(
      `SELECT 1 FROM runs r
       JOIN auth_profiles p ON p.project_id=r.project_id AND p.id=r.auth_profile_id
       WHERE r.project_id=$1 AND r.id=$2
         AND public.auth_profile_login_breaker_open(r.project_id,p.id,p.version)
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
    const prior = retryState(job.result?.['signInRetry']);
    const authExpiryRetryCount = job.result?.['authExpiryReadRetryCount'];
    if (
      authExpiryRead &&
      typeof authExpiryRetryCount === 'number' &&
      authExpiryRetryCount >= 1
    )
      return false;
    // A LocalQA RATE_LIMITED with a current-fence session is provider-side;
    // only the explicit transactionally persisted contention ticket overrides
    // that row-presence heuristic. Legacy unmarked refusals remain compatible.
    const hasCurrentSession = (attempt.rowCount ?? attempt.rows.length) > 0;
    const contention =
      failure.code === 'RATE_LIMITED' &&
      !hasCurrentSession &&
      ((prior.source === 'contention' && prior.admittedAt === null) ||
        prior.source === null);
    let contentionExpired = false;
    if (contention && prior.contentionSince) {
      contentionExpired =
        (
          await client.query<{ expired: boolean }>(
            `SELECT $1::timestamptz <= clock_timestamp()
                    -($2::bigint*interval '1 millisecond') AS expired`,
            [prior.contentionSince, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS],
          )
        ).rows[0]?.expired === true;
    }
    if (job.role === 'reproducer' && !contention && !authExpiryRead)
      return false;
    let delaySeconds: number;
    let queueRank = 0;
    let scheduledAt: string | null = null;
    let next: SignInRetryState;
    if (contention) {
      // Waited the full allowance: report the refused sign-in as RATE_LIMITED.
      // It is not AUTH_FAILED, which reads as a rejected account.
      if (contentionExpired) return false;
      if (
        prior.source === 'contention' &&
        prior.admittedAt === null &&
        prior.contentionSince &&
        prior.queuePosition &&
        prior.contentionAvailableAt
      ) {
        queueRank = prior.queuePosition - 1;
        scheduledAt = prior.contentionAvailableAt;
        next = prior;
      } else {
        const profile = (
          await client.query<{ auth_profile_id: string | null }>(
            'SELECT auth_profile_id FROM runs WHERE project_id=$1 AND id=$2',
            [scope.projectId, run.id],
          )
        ).rows[0];
        if (!profile?.auth_profile_id) return false;
        // Legacy contention jobs acquire a stable place under the same account
        // admission lock. New refusals receive their queue ticket at admission.
        await lockSignInAdmission(
          client,
          scope.projectId,
          profile.auth_profile_id,
        );
        const window = (
          await client.query<{ since: string }>(
            `SELECT COALESCE($1::timestamptz, clock_timestamp())::text AS since`,
            [prior.contentionSince],
          )
        ).rows[0];
        if (!window?.since) return false;
        const queue = (
          await client.query<{ ahead: number }>(
            `WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS at), waiting AS MATERIALIZED (
               SELECT waiting.id,
                      COALESCE((
                        CASE
                          WHEN COALESCE(waiting.result->'signInRetry'->>'contentionSince','')
                                 ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?([Zz]|[+-][0-9]{2}(:?[0-9]{2})?)?$'
                            AND pg_input_is_valid(waiting.result->'signInRetry'->>'contentionSince','timestamptz')
                          THEN (waiting.result->'signInRetry'->>'contentionSince')::timestamptz
                          ELSE NULL::timestamptz
                        END
                      ),waiting.available_at) AS ticket_at
               FROM jobs waiting
               JOIN runs waiting_run ON waiting_run.project_id=waiting.project_id
                 AND waiting_run.id=waiting.run_id
               JOIN runs current_run ON current_run.project_id=$1 AND current_run.id=$2
               LEFT JOIN task_leases current_lease
                 ON current_lease.project_id=waiting.project_id
                AND current_lease.task_id=waiting.id
                AND current_lease.fencing_token=waiting.fencing_token
               CROSS JOIN clock
               WHERE waiting.project_id=$1 AND waiting.id<>$3::uuid
                 AND waiting_run.status IN ('queued','running')
                 AND waiting_run.termination_reason IS NULL
                 AND waiting_run.auth_profile_id=current_run.auth_profile_id
                 AND waiting_run.auth_profile_id IS NOT NULL
                 AND waiting.result->'signInRetry'->>'lastCode'='RATE_LIMITED'
                 AND waiting.result->'signInRetry'->>'source' IS DISTINCT FROM 'provider'
                 AND waiting.result->'signInRetry'->>'admittedAt' IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM auth_execution_sessions current_session
                   WHERE current_session.project_id=waiting.project_id
                     AND current_session.task_id=waiting.id
                     AND current_session.fencing_token=waiting.fencing_token
                 )
                 AND (
                   (waiting.status='queued'
                     AND waiting.available_at >= clock.at-interval '30 seconds'
                     AND waiting.available_at <= clock.at+interval '20 seconds')
                   OR
                   (waiting.status='running'
                     AND waiting.lease_until>clock.at
                     AND current_lease.lease_until>clock.at
                     AND current_lease.released_at IS NULL
                     AND current_lease.claimed_at>=clock.at-interval '30 seconds')
                 )
             )
             SELECT count(*) FILTER (
               WHERE (waiting.ticket_at,waiting.id)<($4::timestamptz,$3::uuid)
             )::int AS ahead
             FROM clock LEFT JOIN waiting ON true`,
            [scope.projectId, run.id, job.id, window.since],
          )
        ).rows[0];
        queueRank = Math.max(0, Number(queue?.ahead) || 0);
        next = {
          ...prior,
          contentionSince: window.since,
          lastCode: failure.code,
          source: 'contention',
          queuePosition: queueRank + 1,
          admittedAt: null,
        };
      }
      if (!scheduledAt) {
        const schedule = (
          await client.query<{ available_at: string }>(
            `SELECT (clock_timestamp()+$1::integer*interval '1 second'
                    +$2::integer*interval '1 microsecond')::text AS available_at`,
            [SIGN_IN_CONTENTION_RETRY_SECONDS, queueRank],
          )
        ).rows[0];
        if (!schedule?.available_at) return false;
        scheduledAt = schedule.available_at;
      }
      next = {
        ...next,
        contentionAvailableAt: scheduledAt,
        source: 'contention',
        queuePosition: queueRank + 1,
        admittedAt: null,
      };
      delaySeconds = SIGN_IN_CONTENTION_RETRY_SECONDS;
    } else if (authExpiryRead) {
      delaySeconds = SIGN_IN_CONTENTION_RETRY_SECONDS;
      next = {
        ...prior,
        lastCode: failure.code,
        source: 'provider',
        contentionSince: null,
        queuePosition: null,
        contentionAvailableAt: null,
        admittedAt: null,
      };
    } else {
      const delay = SIGN_IN_RETRY_DELAYS_SECONDS[prior.providerRetries];
      if (delay === undefined) return false;
      delaySeconds = delay;
      next = {
        ...prior,
        providerRetries: prior.providerRetries + 1,
        contentionSince: null,
        lastCode: failure.code,
        source: 'provider',
        queuePosition: null,
        contentionAvailableAt: null,
        admittedAt: null,
      };
    }

    await releaseTaskForRequeue(coordinator, client, run, job, {
      stepSummary: 'Task paused: sign-in will be retried',
      releaseRunInitializingLocks: false,
    });
    // Keep any in-progress case_attempt row in status='running' so re-claiming
    // this task_id reuses the attempt without burning attempt_number.
    const retryMetadata = authExpiryRead
      ? {
          authExpiryReadRetryCount: 1,
          authExpiryReadFailure: failure.expiryRead,
        }
      : {};
    const requeued = (
      await client.query<{ available_at: Date | string }>(
        `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
           available_at=COALESCE($4::timestamptz,
             clock_timestamp()+$3::integer*interval '1 second'
               +$5::integer*interval '1 microsecond'),
           result=(jsonb_set(COALESCE(result,'{}'::jsonb),'{signInRetry}',
             (CASE WHEN jsonb_typeof(result->'signInRetry')='object'
               THEN result->'signInRetry' ELSE '{}'::jsonb END)
             ||$2::jsonb,true)||$6::jsonb)
         WHERE id=$1 RETURNING available_at`,
        [
          job.id,
          JSON.stringify(next),
          delaySeconds,
          scheduledAt,
          queueRank,
          JSON.stringify(retryMetadata),
        ],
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
          source: contention ? 'contention' : 'provider',
          contention,
          queuePosition: contention ? next.queuePosition : null,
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
