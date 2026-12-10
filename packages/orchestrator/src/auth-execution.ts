import { randomUUID, randomBytes, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  appendEvent,
  isLocalRecovery,
  StorageError,
  reconcileExpiredOtpInputs,
  type WorkerScope,
  type LeaseProof,
} from '@localqa/storage';
import type { Coordinator, JobRow } from './core.js';
import type { AuthProfile, Run } from '@localqa/contracts';
import { readRunAuthProfile } from './auth-profile.js';

/**
 * Which tasks may run the private sign-in flow: the run-level auth job, or
 * (Mo-style) an executor/reproducer of a session-managed smoke run signing in
 * inside its own browser. `self` sign-ins never capture or import state.
 *
 * A session explorer signs in the same way when the run is login-bound: it is
 * how the main AI sees the signed-in pages at all (an explorer that stays
 * anonymous only ever observes the login page and then has to guess). A page the
 * planner listed as a signed-out target is explored anonymously, so "smoke the
 * login page" still works.
 */
export async function signInKind(
  coordinator: Pick<Coordinator, 'sessions'>,
  client: PoolClient,
  job: Pick<JobRow, 'role' | 'document'> &
    Partial<Pick<JobRow, 'case_id'>> & {
      result?: unknown;
    },
  run: Run,
): Promise<'auth' | 'self' | null> {
  const stage = job.document.summary;
  if (stage === 'auth') return 'auth';
  if (
    run.executionMode === 'smoke' &&
    job.role === 'explorer' &&
    stage === 'explore' &&
    (await coordinator.sessions.read(client, run)) !== null
  ) {
    // Only the enqueueing server writes this flag; it names the target the
    // planner explicitly asked to see without signing in.
    const signedOut =
      job.result !== null &&
      typeof job.result === 'object' &&
      (job.result as { signedOut?: unknown }).signedOut === true;
    return signedOut ? null : 'self';
  }
  if (
    run.executionMode === 'smoke' &&
    ((job.role === 'executor' && stage === 'execute') ||
      (job.role === 'reproducer' && stage === 'reproduce')) &&
    (await coordinator.sessions.read(client, run)) !== null
  ) {
    // The immutable case, never a worker result flag, owns signed-out work.
    const row = job.case_id
      ? (
          await client.query<{ document: { requiresLogin?: boolean } }>(
            'SELECT document FROM run_cases WHERE id=$1 AND project_id=$2 AND run_id=$3',
            [job.case_id, run.projectId, run.id],
          )
        ).rows[0]
      : null;
    return row?.document.requiresLogin === false ? null : 'self';
  }
  return null;
}

export type AuthSessionPurpose = 'initializer' | 'importer';
export type AuthSessionStatus = 'allocated' | 'active' | 'ended' | 'revoked';

export interface AuthSessionBinding {
  sessionId: string;
  projectId: string;
  runId: string;
  taskId: string;
  workerId: string;
  fencingToken: number;
  contextVersion: number;
  contextId: string;
  profileId: string;
  profileVersion: number;
  authEpoch: number;
  purpose: AuthSessionPurpose;
  status: AuthSessionStatus;
  expiresAt: string;
}

interface RawSessionRow {
  id: string;
  project_id: string;
  run_id: string;
  task_id: string;
  worker_id: string;
  fencing_token: string;
  context_version: number;
  context_id: string;
  auth_profile_id: string;
  auth_profile_version: number;
  auth_epoch: number;
  purpose: AuthSessionPurpose;
  status: AuthSessionStatus;
  activation_ticket_hash: string | null;
  activation_ticket_issued_at: Date | null;
  activated_at: Date | null;
  ended_at: Date | null;
  end_reason: string | null;
  expires_at: Date;
  created_at: Date;
  /** True only when this transaction inserted the run_auth_scopes row. */
  scope_created?: boolean;
}
export class AuthSignInContentionError extends StorageError {
  constructor(
    readonly sessionId: string,
    readonly contentionSince: string,
    readonly queuePosition: number,
    readonly retryAt: string,
    readonly scopeCreated = false,
  ) {
    super('RATE_LIMITED');
    this.name = 'AuthSignInContentionError';
  }
}

function toBinding(row: RawSessionRow): AuthSessionBinding {
  return {
    sessionId: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    taskId: row.task_id,
    workerId: row.worker_id,
    fencingToken: Number(row.fencing_token),
    contextVersion: row.context_version,
    contextId: row.context_id,
    profileId: row.auth_profile_id,
    profileVersion: row.auth_profile_version,
    authEpoch: row.auth_epoch,
    purpose: row.purpose,
    status: row.status,
    expiresAt: row.expires_at.toISOString(),
  };
}

function verifySessionCaller(
  row: RawSessionRow,
  scope: WorkerScope,
  proof: LeaseProof,
): void {
  if (
    row.project_id !== scope.projectId ||
    row.task_id !== proof.taskId ||
    row.worker_id !== scope.workerId ||
    row.fencing_token !== String(proof.fencingToken) ||
    row.context_version !== proof.contextVersion
  ) {
    throw new StorageError('LEASE_EXPIRED');
  }
}

export const AUTH_PROFILE_BREAKER_MESSAGE =
  '该认证配置登录失败（疑似密码错误），已暂停使用以免锁定账号，请在环境与认证中更新。';

/** Reuse the agent driver's explicit blocked signal and its password/lockout
 * vocabulary. Network, browser and provider failures have other reason codes
 * and never open this circuit. The free-form detail is tested only in memory. */
export function isInvalidCredentialLoginFailure(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const failure = value as {
    reasonCode?: unknown;
    text?: unknown;
    detail?: unknown;
    credentialRisk?: unknown;
    category?: unknown;
  };
  if (failure.credentialRisk === true || failure.category === 'locked')
    return failure.reasonCode === 'AGENT_LOGIN_BLOCKED';
  const text =
    typeof failure.text === 'string'
      ? failure.text
      : typeof failure.detail === 'string'
        ? failure.detail
        : null;
  if (failure.reasonCode !== 'AGENT_LOGIN_BLOCKED' || text === null)
    return false;
  return /账[号户](?:已|被|即将|可能)?(?:锁定|冻结)|密码(?:错误|不正确|无效|过期)|用户名或密码(?:错误|不正确)|(?:账号|账户)(?:或密码)?错误|账号不存在|锁住|account (?:is )?locked|locked account|lockout|invalid[ ._-]?password|password (?:is )?(?:invalid|expired|incorrect|wrong)|expired password|invalid[ ._-]?credentials|invalid (?:username|user name|account)(?: or)? password/i.test(
    text.slice(0, 400),
  );
}

/**
 * How many sign-ins of one agent/form account (any sharing policy except
 * exclusive_run) may be in flight at once, but only while the profile
 * version's most recent finished sign-in succeeded and its credential breaker
 * is closed. Any other history (a failed, cancelled or interrupted attempt, or
 * none yet) admits one at a time.
 *
 * The cost is lockout risk. If the password stops working, every attempt
 * already in flight may submit it before the first failure opens the breaker,
 * so the worst case is this many failed attempts in a row before the breaker
 * stops the rest (the 114 admin account came close to locking at 6).
 */
export const KNOWN_GOOD_SIGN_IN_CONCURRENCY = 3;

/**
 * Serializes sign-in admission for one account: one transaction at a time
 * counts its in-flight sign-ins, so racing allocations never both see the same
 * free slot. Transaction-scoped: released at commit or rollback.
 */
export async function lockSignInAdmission(
  client: PoolClient,
  projectId: string,
  profileId: string,
): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `auth-sign-in:${projectId}:${profileId}`,
  ]);
}

export async function authProfileLoginBreakerOpen(
  client: PoolClient,
  projectId: string,
  profileId: string,
  version: number,
): Promise<boolean> {
  const found = (
    await client.query<{ open: boolean }>(
      'SELECT public.auth_profile_login_breaker_open($1,$2,$3) AS open',
      [projectId, profileId, version],
    )
  ).rows[0];
  return found?.open === true;
}

export async function openAuthProfileLoginBreaker(
  client: PoolClient,
  input: {
    projectId: string;
    profileId: string;
    version: number;
    sessionId: string;
  },
): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO auth_profile_login_breakers(
       project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id
     ) VALUES($1,$2,$3,'invalid_credentials',$4)
     ON CONFLICT DO NOTHING
     RETURNING source_session_id`,
    [input.projectId, input.profileId, input.version, input.sessionId],
  );
  return (inserted.rowCount ?? 0) > 0;
}

async function verifyLeaseNotExpired(
  client: PoolClient,
  proof: LeaseProof,
): Promise<Date> {
  const leaseRow = (
    await client.query<{ lease_until: Date }>(
      `SELECT l.lease_until
       FROM task_leases l
       JOIN jobs j ON j.project_id=l.project_id AND j.id=l.task_id AND j.fencing_token=l.fencing_token
       WHERE l.task_id = $1
         AND l.fencing_token = $2
         AND l.released_at IS NULL
         AND l.lease_until > clock_timestamp()
         AND j.lease_until > clock_timestamp()
         AND j.status = 'running'`,
      [proof.taskId, proof.fencingToken],
    )
  ).rows[0];

  if (!leaseRow) {
    throw new StorageError('LEASE_EXPIRED');
  }

  return leaseRow.lease_until;
}

async function verifySessionNotExpired(
  client: PoolClient,
  sessionId: string,
): Promise<void> {
  const sessionRow = (
    await client.query<{ id: string }>(
      `SELECT id FROM auth_execution_sessions
       WHERE id = $1 AND expires_at > clock_timestamp()`,
      [sessionId],
    )
  ).rows[0];

  if (!sessionRow) {
    throw new StorageError('LEASE_EXPIRED');
  }
}

export class AuthExecutionManager {
  constructor(private readonly coordinator: Coordinator) {}

  /**
   * A renewed Worker lease is necessary but not sufficient for a private
   * browser session. Extend only the exact active session in a separate short
   * transaction after Phase 1 renews the task/lease fence. This deliberately
   * does not depend on acquiring the shared run row lock in heartbeat Phase 2.
   */
  async renewForHeartbeat(
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<void> {
    await this.coordinator.tx(async (client) => {
      await client.query("SET LOCAL lock_timeout = '3s'");
      await this.renewForHeartbeatInTransaction(client, scope, proof);
    });
  }

  private async renewForHeartbeatInTransaction(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<void> {
    const job = (
      await client.query<JobRow>(
        `SELECT j.* FROM jobs j
         JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id
           AND l.fencing_token=j.fencing_token
         WHERE j.project_id=$1 AND j.id=$2 AND j.worker_id=$3
           AND j.fencing_token=$4 AND j.status='running'
           AND j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp()
           AND l.released_at IS NULL AND l.token_hash=$5
         FOR UPDATE OF j,l`,
        [
          scope.projectId,
          proof.taskId,
          scope.workerId,
          proof.fencingToken,
          createHash('sha256').update(proof.leaseToken).digest('hex'),
        ],
      )
    ).rows[0];
    // Phase 2 stays the authority for lease/run-state errors. Here a mismatch
    // only means "do not renew": a queued/stopping run or a lost lease must not
    // turn a heartbeat into LEASE_EXPIRED (the old in-Phase-2 code skipped).
    if (!job || isLocalRecovery(job)) return;
    const run = (
      await client.query<{ context_version: number; status: string }>(
        'SELECT context_version,status FROM runs WHERE project_id=$1 AND id=$2',
        [scope.projectId, job.run_id],
      )
    ).rows[0];
    if (
      !run ||
      run.context_version !== proof.contextVersion ||
      run.status !== 'running'
    )
      return;
    const scopeRow = (
      await client.query<{ status: string; auth_epoch: number }>(
        'SELECT status,auth_epoch FROM run_auth_scopes WHERE project_id=$1 AND run_id=$2 FOR SHARE',
        [scope.projectId, job.run_id],
      )
    ).rows[0];
    const session = (
      await client.query<RawSessionRow>(
        `SELECT * FROM auth_execution_sessions
         WHERE project_id=$1 AND task_id=$2 AND worker_id=$3
           AND fencing_token=$4 AND context_version=$5 AND status='active'
         FOR UPDATE`,
        [
          scope.projectId,
          proof.taskId,
          scope.workerId,
          proof.fencingToken,
          proof.contextVersion,
        ],
      )
    ).rows[0];
    if (!session) return;
    if (
      !scopeRow ||
      scopeRow.status === 'revoked' ||
      scopeRow.auth_epoch !== session.auth_epoch ||
      !session.activated_at
    )
      throw new StorageError('AUTH_FAILED');
    const profile = (
      await client.query<{ revoked: boolean }>(
        'SELECT revoked FROM auth_profiles WHERE project_id=$1 AND id=$2 FOR SHARE',
        [scope.projectId, session.auth_profile_id],
      )
    ).rows[0];
    if (!profile || profile.revoked) throw new StorageError('AUTH_FAILED');
    const currentLeaseUntil = await verifyLeaseNotExpired(client, proof);
    const now = Date.now();
    const hardDeadline = session.activated_at.getTime() + 5 * 60 * 1000;
    if (session.expires_at.getTime() <= now || hardDeadline <= now)
      throw new StorageError('LEASE_EXPIRED');
    const newExpiry = new Date(
      Math.min(currentLeaseUntil.getTime(), hardDeadline),
    );
    if (newExpiry.getTime() > session.expires_at.getTime())
      await client.query(
        `UPDATE auth_execution_sessions SET expires_at=$2
         WHERE id=$1 AND status='active' AND expires_at>clock_timestamp()`,
        [session.id, newExpiry],
      );
  }

  private contentionTicketSince(job: JobRow): string | null {
    const raw = job.result?.['signInRetry'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const retry = raw as Record<string, unknown>;
    const admittedAt = retry['admittedAt'];
    const source = retry['source'];
    const since = retry['contentionSince'];
    if (typeof since !== 'string' || !Number.isFinite(Date.parse(since)))
      return null;
    return (source === 'contention' ||
      source === null ||
      source === undefined) &&
      admittedAt == null &&
      retry['lastCode'] === 'RATE_LIMITED'
      ? new Date(Date.parse(since)).toISOString()
      : null;
  }

  private async activeContentionAhead(
    client: PoolClient,
    job: JobRow,
    session: RawSessionRow,
    currentSince: string | null,
  ): Promise<{ now: string; ahead: number; retryAt: string }> {
    const row = (
      await client.query<{
        now_at: string;
        ahead: number;
        retry_at: string;
      }>(
        `WITH clock AS MATERIALIZED (
           SELECT clock_timestamp() AS at
         ), current_ticket AS MATERIALIZED (
           SELECT clock.at,
                  CASE
                    WHEN COALESCE($4::text,'')
                           ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?([Zz]|[+-][0-9]{2}(:?[0-9]{2})?)?$'
                      AND pg_input_is_valid($4::text,'timestamptz')
                    THEN $4::text::timestamptz
                    ELSE NULL::timestamptz
                  END AS since
           FROM clock
         ), waiting AS MATERIALIZED (
           SELECT waiting.id,
                  COALESCE((
                    CASE
                      WHEN COALESCE(waiting.result->'signInRetry'->>'contentionSince','')
                             ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?([Zz]|[+-][0-9]{2}(:?[0-9]{2})?)?$'
                        AND pg_input_is_valid(waiting.result->'signInRetry'->>'contentionSince','timestamptz')
                      THEN (waiting.result->'signInRetry'->>'contentionSince')::timestamptz
                      ELSE NULL::timestamptz
                    END
                  ), waiting.available_at) AS ticket_at
           FROM jobs waiting
           JOIN runs waiting_run ON waiting_run.project_id=waiting.project_id
             AND waiting_run.id=waiting.run_id
           LEFT JOIN task_leases current_lease
             ON current_lease.project_id=waiting.project_id
            AND current_lease.task_id=waiting.id
            AND current_lease.fencing_token=waiting.fencing_token
           CROSS JOIN clock
           WHERE waiting.project_id=$1 AND waiting.id<>$2::uuid
             AND waiting.status IN ('queued','running')
             AND waiting_run.status IN ('queued','running')
             AND waiting_run.termination_reason IS NULL
             AND waiting_run.auth_profile_id=$3
             AND waiting.result->'signInRetry'->>'lastCode'='RATE_LIMITED'
             AND waiting.result->'signInRetry'->>'source' IS DISTINCT FROM 'provider'
             AND waiting.result->'signInRetry'->>'admittedAt' IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM auth_execution_sessions used_session
               WHERE used_session.project_id=waiting.project_id
                 AND used_session.task_id=waiting.id
                 AND used_session.fencing_token=waiting.fencing_token
             )
             AND (
               (waiting.status='queued'
                 AND waiting.available_at >= clock.at-interval '30 seconds'
                 AND waiting.available_at <= clock.at+interval '20 seconds')
               OR
               (waiting.status='running'
                 AND waiting.lease_until > clock.at
                 AND current_lease.lease_until > clock.at
                 AND current_lease.released_at IS NULL
                 AND current_lease.claimed_at >= clock.at-interval '30 seconds')
             )
         )
         SELECT current_ticket.at::text AS now_at,
                count(waiting.id) FILTER (
                  WHERE waiting.id IS NOT NULL
                    AND (waiting.ticket_at,waiting.id)
                      < (COALESCE(current_ticket.since,current_ticket.at),$2::uuid)
                )::integer AS ahead,
                (current_ticket.at+interval '15 seconds'
                  +count(waiting.id) FILTER (
                    WHERE waiting.id IS NOT NULL
                      AND (waiting.ticket_at,waiting.id)
                        < (COALESCE(current_ticket.since,current_ticket.at),$2::uuid)
                  )*interval '1 microsecond')::text AS retry_at
         FROM current_ticket LEFT JOIN waiting ON true
         GROUP BY current_ticket.at,current_ticket.since`,
        [session.project_id, job.id, session.auth_profile_id, currentSince],
      )
    ).rows[0];
    if (!row?.now_at || !row.retry_at)
      throw new StorageError('SERVICE_UNAVAILABLE');
    return {
      now: row.now_at,
      ahead: Math.max(0, Number(row.ahead) || 0),
      retryAt: row.retry_at,
    };
  }

  private async assertContentionQueueTurn(
    client: PoolClient,
    job: JobRow,
    session: RawSessionRow,
    availableSlots: number,
  ): Promise<void> {
    const currentSince = this.contentionTicketSince(job);
    const { ahead } = await this.activeContentionAhead(
      client,
      job,
      session,
      currentSince,
    );
    // Reservations already in flight consume the first (limit-inFlight) slots;
    // active tickets ahead may fill only those remaining slots. A stale queue
    // head does not block a free account slot indefinitely.
    if (ahead >= availableSlots)
      await this.throwContention(client, job, session);
  }

  private async throwContention(
    client: PoolClient,
    job: JobRow,
    session: RawSessionRow,
  ): Promise<never> {
    const currentSince = this.contentionTicketSince(job);
    const ticket = await this.activeContentionAhead(
      client,
      job,
      session,
      currentSince,
    );
    throw new AuthSignInContentionError(
      session.id,
      currentSince ?? ticket.now,
      ticket.ahead + 1,
      ticket.retryAt,
      session.scope_created === true,
    );
  }
  private async assertNoOtherCredentialLogin(
    client: PoolClient,
    scope: WorkerScope,
    job: JobRow,
    session: RawSessionRow,
  ): Promise<void> {
    const active = (
      await client.query(
        `SELECT 1 FROM auth_execution_sessions s JOIN jobs j
           ON j.project_id=s.project_id AND j.run_id=s.run_id
          AND j.id=s.task_id AND j.fencing_token=s.fencing_token
         WHERE s.project_id=$1 AND s.auth_profile_id=$2 AND s.purpose='initializer'
           AND s.status IN ('allocated','active') AND s.id<>$3
           AND j.status='running' LIMIT 1`,
        [scope.projectId, session.auth_profile_id, session.id],
      )
    ).rowCount;
    if (active) await this.throwContention(client, job, session);
  }

  /**
   * Admission of an agent/form sign-in for an account that is not
   * exclusive_run, decided under the account's admission lock. Up to
   * KNOWN_GOOD_SIGN_IN_CONCURRENCY sign-ins of the profile (any version) run
   * at once while this version's latest finished sign-in is `signed_in`;
   * otherwise a new attempt also takes the single in-flight lock, as before.
   * Busy is RATE_LIMITED before any credential is used: the allocation rolls
   * back and the Worker requeues the task (see sign-in-retry.ts).
   */
  private async admitSharedCredentialLogin(
    client: PoolClient,
    scope: WorkerScope,
    job: JobRow,
    session: RawSessionRow,
    fresh: boolean,
  ): Promise<number> {
    // allocateAuthSession holds the per-account advisory lock from before
    // scope/session allocation through its commit or rollback.
    // A parallel attempt may have opened the breaker while this one waited.
    if (
      await authProfileLoginBreakerOpen(
        client,
        scope.projectId,
        session.auth_profile_id,
        session.auth_profile_version,
      )
    )
      throw new StorageError('RATE_LIMITED', AUTH_PROFILE_BREAKER_MESSAGE);
    const latest = (
      await client.query<{ known_good: boolean }>(
        `SELECT end_reason='signed_in' AS known_good
         FROM auth_execution_sessions
         WHERE project_id=$1 AND auth_profile_id=$2 AND auth_profile_version=$3
           AND purpose='initializer' AND ended_at IS NOT NULL
           AND end_reason IS DISTINCT FROM 'model_transient'
         ORDER BY ended_at DESC, id DESC LIMIT 1`,
        [
          scope.projectId,
          session.auth_profile_id,
          session.auth_profile_version,
        ],
      )
    ).rows[0];
    const limit =
      latest?.known_good === true ? KNOWN_GOOD_SIGN_IN_CONCURRENCY : 1;
    if (limit === 1 && fresh)
      await this.holdCredential(client, scope, job, session);
    const inFlight =
      (
        await client.query<{ in_flight: number }>(
          `SELECT count(*)::integer AS in_flight
           FROM auth_execution_sessions s JOIN jobs j
             ON j.project_id=s.project_id AND j.run_id=s.run_id
            AND j.id=s.task_id AND j.fencing_token=s.fencing_token
           WHERE s.project_id=$1 AND s.auth_profile_id=$2 AND s.purpose='initializer'
             AND s.status IN ('allocated','active') AND s.id<>$3
             AND j.status='running'`,
          [scope.projectId, session.auth_profile_id, session.id],
        )
      ).rows[0]?.in_flight ?? 0;
    if (inFlight >= limit) await this.throwContention(client, job, session);
    return limit - inFlight;
  }

  private async validateImporterCaller(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
  ): Promise<void> {
    const row = (
      await client.query<{ purpose: string }>(
        'SELECT purpose FROM auth_execution_sessions WHERE id=$1 AND project_id=$2',
        [sessionId, scope.projectId],
      )
    ).rows[0];
    if (row?.purpose === 'importer')
      await this.coordinator.authImportService.validateSession(
        client,
        scope,
        proof,
        sessionId,
      );
  }

  private async markContentionTicketAdmitted(
    client: PoolClient,
    job: JobRow,
  ): Promise<void> {
    if (!this.contentionTicketSince(job)) return;
    const updated = await client.query(
      `UPDATE jobs SET result=jsonb_set(
         COALESCE(result,'{}'::jsonb),'{signInRetry}',
         (CASE WHEN jsonb_typeof(result->'signInRetry')='object'
           THEN result->'signInRetry' ELSE '{}'::jsonb END)
         ||jsonb_build_object('admittedAt',clock_timestamp()::text),true)
       WHERE project_id=$1 AND id=$2 AND worker_id=$3
         AND fencing_token=$4 AND status='running'`,
      [job.project_id, job.id, job.worker_id, job.fencing_token],
    );
    if (updated.rowCount !== 1) throw new StorageError('LEASE_EXPIRED');
  }

  allocateAuthImporterSession(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    authStateId: string,
  ): Promise<AuthSessionBinding> {
    return this.coordinator.authImportService.allocate(
      client,
      scope,
      proof,
      authStateId,
    );
  }

  async allocateAuthSession(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<AuthSessionBinding> {
    // 1. Lock job/lease, then run
    const { job, run } = await this.coordinator.validateLease(
      client,
      scope,
      proof,
    );

    // Initializer permits the run's auth job, and (Mo-style) a session
    // executor/reproducer signing in inside its own browser.
    const kind = await signInKind(this.coordinator, client, job, run);
    if (!kind) {
      throw new StorageError('POLICY_DENIED');
    }

    // 2. Self sign-ins select the current profile; other auth jobs remain frozen.
    const profileDoc = await readRunAuthProfile(
      client,
      run,
      kind === 'self',
      proof,
    );
    if (!profileDoc) throw new StorageError('AUTH_FAILED');
    if (profileDoc.mode === 'none') throw new StorageError('POLICY_DENIED');
    const credentialLogin =
      profileDoc.mode === 'agent' || profileDoc.mode === 'form';
    const exclusive = profileDoc.sharingPolicy === 'exclusive_run';
    if (
      credentialLogin &&
      (await authProfileLoginBreakerOpen(
        client,
        scope.projectId,
        profileDoc.id,
        profileDoc.version,
      ))
    )
      throw new StorageError('RATE_LIMITED', AUTH_PROFILE_BREAKER_MESSAGE);
    if (credentialLogin || exclusive)
      await lockSignInAdmission(client, scope.projectId, profileDoc.id);

    // 3. Lock scope FOR UPDATE
    let scopeRow = (
      await client.query<{
        auth_epoch: number;
        status: string;
        context_version: number;
        auth_profile_id: string;
        auth_profile_version: number;
      }>(
        `SELECT auth_epoch, status, context_version, auth_profile_id, auth_profile_version
         FROM run_auth_scopes
         WHERE project_id = $1 AND run_id = $2
         FOR UPDATE`,
        [scope.projectId, run.id],
      )
    ).rows[0];

    // 4. Lock session FOR UPDATE
    const existing = (
      await client.query<RawSessionRow>(
        `SELECT * FROM auth_execution_sessions
         WHERE task_id = $1 AND fencing_token = $2
         FOR UPDATE`,
        [proof.taskId, proof.fencingToken],
      )
    ).rows[0];

    // 5. Lock profile FOR SHARE (the final lock in the order: job/lease -> run -> scope -> session -> profile)
    const profileRow = (
      await client.query<{
        id: string;
        revoked: boolean;
        version: number;
        status: string;
      }>(
        `SELECT p.id,p.revoked,p.version,v.document->>'status' AS status
         FROM auth_profiles p
         JOIN auth_profile_versions v ON v.project_id=p.project_id
           AND v.auth_profile_id=p.id AND v.version=p.version
         WHERE p.project_id=$1 AND p.id=$2 AND p.deleted_at IS NULL
         FOR SHARE OF p`,
        [scope.projectId, profileDoc.id],
      )
    ).rows[0];

    if (
      !profileRow ||
      profileRow.revoked !== false ||
      (kind === 'self' &&
        (profileRow.status !== 'active' ||
          (!existing && profileRow.version !== profileDoc.version)))
    ) {
      throw new StorageError('AUTH_FAILED');
    }

    // 6. Post-lock re-check: verify lease has NOT expired while waiting on FOR SHARE lock
    const currentLeaseUntil = await verifyLeaseNotExpired(client, proof);

    // Validate scope row if already existed
    const scopeCreated = !scopeRow;
    if (!scopeRow) {
      scopeRow = (
        await client.query<{
          auth_epoch: number;
          status: string;
          context_version: number;
          auth_profile_id: string;
          auth_profile_version: number;
        }>(
          `INSERT INTO run_auth_scopes(
             project_id, run_id, auth_profile_id, auth_profile_version,
             context_version, auth_epoch, status
           ) VALUES ($1, $2, $3, $4, $5, 1, 'initializing')
           RETURNING auth_epoch, status, context_version, auth_profile_id, auth_profile_version`,
          [
            scope.projectId,
            run.id,
            profileDoc.id,
            profileDoc.version,
            proof.contextVersion,
          ],
        )
      ).rows[0]!;
    } else {
      if (scopeRow.status === 'revoked') {
        throw new StorageError('AUTH_FAILED');
      }
      if (scopeRow.context_version !== proof.contextVersion) {
        throw new StorageError('SCOPE_CHANGED');
      }
      // Self sessions pin their own version; the run scope remains the shared
      // revocation/epoch fence, so changing one task never invalidates siblings.
      if (
        scopeRow.auth_profile_id !== profileDoc.id ||
        (kind === 'auth' &&
          scopeRow.auth_profile_version !== profileDoc.version)
      ) {
        throw new StorageError('AUTH_FAILED');
      }
    }

    if (existing) {
      verifySessionCaller(existing, scope, proof);
      if (
        existing.auth_epoch !== scopeRow.auth_epoch ||
        existing.auth_profile_id !== profileDoc.id ||
        existing.auth_profile_version !== profileDoc.version ||
        (kind === 'self' &&
          existing.context_id !== job.result?.['authContextId'])
      ) {
        throw new StorageError('AUTH_FAILED');
      }
      if (new Date(existing.expires_at) <= new Date()) {
        throw new StorageError('LEASE_EXPIRED');
      }
      if (existing.status === 'allocated') {
        let availableSlots = 1;
        if (credentialLogin) {
          if (!exclusive) {
            availableSlots = await this.admitSharedCredentialLogin(
              client,
              scope,
              job,
              existing,
              false,
            );
          } else {
            if (
              await authProfileLoginBreakerOpen(
                client,
                scope.projectId,
                profileDoc.id,
                profileDoc.version,
              )
            )
              throw new StorageError(
                'RATE_LIMITED',
                AUTH_PROFILE_BREAKER_MESSAGE,
              );
            await this.assertNoOtherCredentialLogin(
              client,
              scope,
              job,
              existing,
            );
          }
        }
        if (credentialLogin || exclusive)
          await this.assertContentionQueueTurn(
            client,
            job,
            existing,
            availableSlots,
          );
        await this.markContentionTicketAdmitted(client, job);
        return toBinding(existing);
      }
      throw new StorageError('VERSION_CONFLICT');
    }

    const sessionId = randomUUID();
    // A self sign-in happens in the task's own, already opened browser: bind
    // the server session to that exact context, never invent another one.
    const taskContext = job.result?.['authContextId'];
    if (
      kind === 'self' &&
      (typeof taskContext !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(taskContext))
    )
      throw new StorageError('VALIDATION_ERROR');
    const contextId = kind === 'self' ? (taskContext as string) : randomUUID();

    const insertedRow = (
      await client.query<RawSessionRow>(
        `INSERT INTO auth_execution_sessions(
           id, project_id, run_id, task_id, worker_id, fencing_token, context_version,
           context_id, auth_profile_id, auth_profile_version, auth_epoch, purpose, status,
           activation_ticket_hash, activation_ticket_issued_at, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, 'initializer', 'allocated',
           NULL, NULL, $12
         ) RETURNING *`,
        [
          sessionId,
          scope.projectId,
          run.id,
          proof.taskId,
          scope.workerId,
          proof.fencingToken,
          proof.contextVersion,
          contextId,
          profileDoc.id,
          profileDoc.version,
          scopeRow.auth_epoch,
          currentLeaseUntil,
        ],
      )
    ).rows[0]!;
    const inserted = scopeCreated
      ? { ...insertedRow, scope_created: true }
      : insertedRow;

    let availableSlots = 1;
    if (exclusive) {
      await this.holdCredential(client, scope, job, inserted);
      // Recheck after taking the per-profile in-flight lock. A prior attempt
      // may have opened the breaker while this transaction waited on the
      // unique profile lock; rollback releases this lock/session without login.
      if (credentialLogin) {
        await this.assertNoOtherCredentialLogin(client, scope, job, inserted);
        if (
          await authProfileLoginBreakerOpen(
            client,
            scope.projectId,
            profileDoc.id,
            profileDoc.version,
          )
        )
          throw new StorageError('RATE_LIMITED', AUTH_PROFILE_BREAKER_MESSAGE);
      }
    } else if (credentialLogin) {
      availableSlots = await this.admitSharedCredentialLogin(
        client,
        scope,
        job,
        inserted,
        true,
      );
    }
    if (credentialLogin || exclusive)
      await this.assertContentionQueueTurn(
        client,
        job,
        inserted,
        availableSlots,
      );
    await this.markContentionTicketAdmitted(client, job);
    if (
      kind === 'self' &&
      profileDoc.version !== run.effectiveConfig.authProfileVersion
    )
      await appendEvent(
        client,
        scope.projectId,
        run.id,
        'auth.profile_version_changed',
        {
          taskId: job.id,
          authProfileId: profileDoc.id,
          frozenVersion: run.effectiveConfig.authProfileVersion,
          selectedVersion: profileDoc.version,
        },
      );

    return toBinding(inserted);
  }

  /**
   * An exclusive account is signed in by one task at a time. A self sign-in
   * takes the existing run lock for its own session and keeps it until its
   * task ends; it never queues. A lock left by a task that no longer runs is
   * stale and reclaimed. Busy means RATE_LIMITED: that case is blocked.
   */
  private async holdCredential(
    client: PoolClient,
    scope: WorkerScope,
    job: JobRow,
    session: RawSessionRow,
  ): Promise<void> {
    const held = (
      await client.query<{
        id: string;
        run_id: string;
        phase: string;
        holder_running: boolean;
      }>(
        `SELECT l.id,l.run_id,l.phase,
           ((j.status='running' AND j.fencing_token=s.fencing_token
              AND (s.status IN ('allocated','active') OR j.document->>'summary'<>'auth'))
             OR (l.phase='granted' AND r.status IN ('queued','running','awaiting_input','cancelling'))) AS holder_running
         FROM auth_profile_run_locks l
         JOIN auth_execution_sessions s ON s.project_id=l.project_id AND s.run_id=l.run_id
           AND s.id=l.auth_session_id
         JOIN jobs j ON j.project_id=s.project_id AND j.run_id=s.run_id AND j.id=s.task_id
         JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
         WHERE l.project_id=$1 AND l.auth_profile_id=$2 AND l.status='held'
         FOR UPDATE OF l`,
        [scope.projectId, session.auth_profile_id],
      )
    ).rows[0];
    if (held) {
      // Another run's lock (or its run-level auth state) stays untouched.
      if (held.run_id !== job.run_id || held.holder_running)
        await this.throwContention(client, job, session);
      await client.query(
        "UPDATE auth_profile_run_locks SET status='released',released_at=clock_timestamp(),release_reason='holder_ended' WHERE id=$1",
        [held.id],
      );
    }
    await client.query(
      `INSERT INTO auth_profile_run_locks(
         id,project_id,auth_profile_id,run_id,auth_session_id,auth_epoch,status,phase,held_at
       ) VALUES($1,$2,$3,$4,$5,$6,'held','initializing',clock_timestamp())
       ON CONFLICT DO NOTHING`,
      [
        randomUUID(),
        scope.projectId,
        session.auth_profile_id,
        job.run_id,
        session.id,
        session.auth_epoch,
      ],
    );
    const acquired = (
      await client.query<{ auth_session_id: string }>(
        "SELECT auth_session_id FROM auth_profile_run_locks WHERE project_id=$1 AND auth_profile_id=$2 AND status='held'",
        [scope.projectId, session.auth_profile_id],
      )
    ).rows[0];
    if (acquired?.auth_session_id !== session.id)
      await this.throwContention(client, job, session);
  }

  async issueAuthActivationTicket(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
  ): Promise<{ activationTicket: string }> {
    // 1. Lock job/lease, then run
    const { run } = await this.coordinator.validateLease(client, scope, proof);
    await this.validateImporterCaller(client, scope, proof, sessionId);

    // 2. Lock scope FOR UPDATE
    const scopeRow = (
      await client.query<{ status: string; auth_epoch: number }>(
        `SELECT status, auth_epoch FROM run_auth_scopes
         WHERE project_id = $1 AND run_id = $2
         FOR UPDATE`,
        [scope.projectId, run.id],
      )
    ).rows[0];

    // 3. Lock session FOR UPDATE
    const row = (
      await client.query<RawSessionRow>(
        `SELECT * FROM auth_execution_sessions
         WHERE project_id = $1 AND id = $2
         FOR UPDATE`,
        [scope.projectId, sessionId],
      )
    ).rows[0];

    if (!row) throw new StorageError('NOT_FOUND');
    verifySessionCaller(row, scope, proof);

    if (
      !scopeRow ||
      scopeRow.status === 'revoked' ||
      scopeRow.auth_epoch !== row.auth_epoch
    ) {
      throw new StorageError('AUTH_FAILED');
    }

    if (row.status !== 'allocated') {
      throw new StorageError('VERSION_CONFLICT');
    }

    // 4. Lock profile FOR SHARE
    const profileRow = (
      await client.query<{ id: string; revoked: boolean }>(
        `SELECT p.id, p.revoked
         FROM auth_profiles p
         WHERE p.project_id = $1 AND p.id = $2
         FOR SHARE OF p`,
        [scope.projectId, row.auth_profile_id],
      )
    ).rows[0];

    if (!profileRow || profileRow.revoked !== false) {
      throw new StorageError('AUTH_FAILED');
    }

    // 5. Post-lock clock re-checks
    await verifyLeaseNotExpired(client, proof);
    await verifySessionNotExpired(client, sessionId);

    const ticket = randomBytes(32).toString('hex');
    const ticketHash = createHash('sha256').update(ticket).digest('hex');

    await client.query(
      `UPDATE auth_execution_sessions
       SET activation_ticket_hash = $1, activation_ticket_issued_at = clock_timestamp()
       WHERE id = $2`,
      [ticketHash, sessionId],
    );

    await this.validateImporterCaller(client, scope, proof, sessionId);
    return { activationTicket: ticket };
  }

  async activateAuthSession(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    ticket: string,
  ): Promise<AuthSessionBinding> {
    // 1. Lock job/lease, then run
    const { run } = await this.coordinator.validateLease(client, scope, proof);
    await this.validateImporterCaller(client, scope, proof, sessionId);

    // 2. Lock scope FOR UPDATE
    const scopeRow = (
      await client.query<{ status: string; auth_epoch: number }>(
        `SELECT status, auth_epoch FROM run_auth_scopes
         WHERE project_id = $1 AND run_id = $2
         FOR UPDATE`,
        [scope.projectId, run.id],
      )
    ).rows[0];

    // 3. Lock session FOR UPDATE
    const row = (
      await client.query<RawSessionRow>(
        `SELECT * FROM auth_execution_sessions
         WHERE project_id = $1 AND id = $2
         FOR UPDATE`,
        [scope.projectId, sessionId],
      )
    ).rows[0];

    if (!row) throw new StorageError('NOT_FOUND');
    verifySessionCaller(row, scope, proof);

    if (
      !scopeRow ||
      scopeRow.status === 'revoked' ||
      scopeRow.auth_epoch !== row.auth_epoch
    ) {
      throw new StorageError('AUTH_FAILED');
    }

    if (row.status !== 'allocated') {
      throw new StorageError('VERSION_CONFLICT');
    }

    // 4. Lock profile FOR SHARE
    const profileRow = (
      await client.query<{ id: string; revoked: boolean }>(
        `SELECT p.id, p.revoked
         FROM auth_profiles p
         WHERE p.project_id = $1 AND p.id = $2
         FOR SHARE OF p`,
        [scope.projectId, row.auth_profile_id],
      )
    ).rows[0];

    if (!profileRow || profileRow.revoked !== false) {
      throw new StorageError('AUTH_FAILED');
    }

    // 5. Post-lock clock re-checks
    await verifyLeaseNotExpired(client, proof);
    await verifySessionNotExpired(client, sessionId);

    const ticketHash = createHash('sha256').update(ticket).digest('hex');
    if (
      !row.activation_ticket_hash ||
      row.activation_ticket_hash !== ticketHash
    ) {
      throw new StorageError('FORBIDDEN');
    }

    const updated = (
      await client.query<RawSessionRow>(
        `UPDATE auth_execution_sessions
         SET status = 'active', activated_at = clock_timestamp(), activation_ticket_hash = NULL
         WHERE id = $1 AND status = 'allocated'
         RETURNING *`,
        [sessionId],
      )
    ).rows[0]!;

    await this.validateImporterCaller(client, scope, proof, sessionId);
    return toBinding(updated);
  }

  async authSession(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
  ): Promise<AuthSessionBinding> {
    // 1. Lock job/lease, then run
    const { run } = await this.coordinator.validateLease(client, scope, proof);
    await this.validateImporterCaller(client, scope, proof, sessionId);

    // 2. Lock scope FOR SHARE
    const scopeRow = (
      await client.query<{ status: string; auth_epoch: number }>(
        `SELECT status, auth_epoch FROM run_auth_scopes
         WHERE project_id = $1 AND run_id = $2
         FOR SHARE`,
        [scope.projectId, run.id],
      )
    ).rows[0];

    // 3. Query session
    const row = (
      await client.query<RawSessionRow>(
        `SELECT * FROM auth_execution_sessions
         WHERE project_id = $1 AND id = $2`,
        [scope.projectId, sessionId],
      )
    ).rows[0];

    if (!row) throw new StorageError('NOT_FOUND');
    verifySessionCaller(row, scope, proof);

    if (
      !scopeRow ||
      scopeRow.status === 'revoked' ||
      scopeRow.auth_epoch !== row.auth_epoch
    ) {
      throw new StorageError('AUTH_FAILED');
    }

    // 4. Lock profile FOR SHARE
    const profileRow = (
      await client.query<{ id: string; revoked: boolean }>(
        `SELECT p.id, p.revoked
         FROM auth_profiles p
         WHERE p.project_id = $1 AND p.id = $2
         FOR SHARE OF p`,
        [scope.projectId, row.auth_profile_id],
      )
    ).rows[0];

    if (!profileRow || profileRow.revoked !== false) {
      throw new StorageError('AUTH_FAILED');
    }

    // 5. Post-lock clock re-checks: verify both lease AND session have not expired
    await verifyLeaseNotExpired(client, proof);
    await verifySessionNotExpired(client, sessionId);

    return toBinding(row);
  }

  async endAuthSession(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    reason = 'completed',
  ): Promise<AuthSessionBinding> {
    // 1. Lock job/lease, then run
    const { job, run } = await this.coordinator.validateLease(
      client,
      scope,
      proof,
    );
    await this.validateImporterCaller(client, scope, proof, sessionId);

    // 2. Lock scope FOR UPDATE
    const scopeRow = (
      await client.query<{ status: string; auth_epoch: number }>(
        `SELECT status, auth_epoch FROM run_auth_scopes
         WHERE project_id = $1 AND run_id = $2
         FOR UPDATE`,
        [scope.projectId, run.id],
      )
    ).rows[0];

    // 3. Lock session FOR UPDATE
    const row = (
      await client.query<RawSessionRow>(
        `SELECT * FROM auth_execution_sessions
         WHERE project_id = $1 AND id = $2
         FOR UPDATE`,
        [scope.projectId, sessionId],
      )
    ).rows[0];

    if (!row) throw new StorageError('NOT_FOUND');
    verifySessionCaller(row, scope, proof);

    if (
      !scopeRow ||
      scopeRow.status === 'revoked' ||
      scopeRow.auth_epoch !== row.auth_epoch
    ) {
      throw new StorageError('AUTH_FAILED');
    }

    // 4. Lock profile FOR SHARE
    const profileRow = (
      await client.query<{ id: string; revoked: boolean }>(
        `SELECT p.id, p.revoked
         FROM auth_profiles p
         WHERE p.project_id = $1 AND p.id = $2
         FOR SHARE OF p`,
        [scope.projectId, row.auth_profile_id],
      )
    ).rows[0];

    if (!profileRow || profileRow.revoked !== false) {
      throw new StorageError('AUTH_FAILED');
    }

    if (row.status === 'ended' || row.status === 'revoked') {
      return toBinding(row);
    }
    if (reason === 'credentials_invalid') {
      if (
        row.purpose !== 'initializer' ||
        !['allocated', 'active'].includes(row.status)
      )
        throw new StorageError('POLICY_DENIED');
      const profile = (
        await client.query<{ document: AuthProfile }>(
          'SELECT document FROM auth_profile_versions WHERE project_id=$1 AND auth_profile_id=$2 AND version=$3',
          [scope.projectId, row.auth_profile_id, row.auth_profile_version],
        )
      ).rows[0]?.document;
      if (!profile || !['agent', 'form'].includes(profile.mode))
        throw new StorageError('POLICY_DENIED');
      await openAuthProfileLoginBreaker(client, {
        projectId: scope.projectId,
        profileId: row.auth_profile_id,
        version: row.auth_profile_version,
        sessionId: row.id,
      });
    }

    // 5. Post-lock clock re-check
    await verifyLeaseNotExpired(client, proof);

    if (row.purpose === 'importer') {
      await this.coordinator.authImportService.endAttempt(
        client,
        scope,
        proof,
        sessionId,
      );
    }
    if (row.purpose === 'initializer') {
      await client.query(
        `UPDATE auth_otp_challenges SET status='expired',
          ciphertext=NULL,nonce=NULL,auth_tag=NULL,key_version=NULL
         WHERE auth_session_id=$1 AND status IN ('pending','submitted')`,
        [sessionId],
      );
      await reconcileExpiredOtpInputs(
        client,
        scope.projectId,
        run.id,
        row.task_id,
      );
    }
    if (
      row.purpose === 'initializer' &&
      (await signInKind(this.coordinator, client, job, run)) === 'self'
    )
      reason = await this.endSelfSignIn(client, scope, proof, row, reason);
    else if (reason === 'signed_in') throw new StorageError('POLICY_DENIED');
    const updated = (
      await client.query<RawSessionRow>(
        `UPDATE auth_execution_sessions
         SET status = 'ended', ended_at = clock_timestamp(), end_reason = $2
         WHERE id = $1
         RETURNING *`,
        [sessionId, reason],
      )
    ).rows[0]!;

    if (row.purpose === 'initializer' && reason !== 'signed_in')
      await client.query(
        "UPDATE auth_profile_run_locks SET status='released',released_at=clock_timestamp(),release_reason=$4 WHERE project_id=$1 AND run_id=$2 AND auth_session_id=$3 AND status='held'",
        [scope.projectId, run.id, row.id, reason],
      );
    else if (row.purpose === 'initializer' && reason === 'signed_in') {
      const sharingPolicy = (
        await client.query<{ sharing_policy: string }>(
          `SELECT document->>'sharingPolicy' AS sharing_policy
           FROM auth_profile_versions
           WHERE project_id=$1 AND auth_profile_id=$2 AND version=$3`,
          [scope.projectId, row.auth_profile_id, row.auth_profile_version],
        )
      ).rows[0]?.sharing_policy;
      if (sharingPolicy === 'shared_state')
        await client.query(
          "UPDATE auth_profile_run_locks SET status='released',released_at=clock_timestamp(),release_reason='shared_state_signed_in' WHERE project_id=$1 AND run_id=$2 AND auth_session_id=$3 AND status='held'",
          [scope.projectId, run.id, row.id],
        );
    }
    if (row.purpose === 'importer') {
      await verifyLeaseNotExpired(client, proof);
      await verifySessionNotExpired(client, sessionId);
    }
    return toBinding(updated);
  }

  /**
   * A self sign-in leaves no private authority behind. `signed_in` is the
   * only success ending and needs this session's server-verified success
   * gate; the exclusive lock then stays with the task until it ends. Any
   * other ending releases the lock. Unsettled private intents are charged as
   * unknown, never replayed, so the task can still report its result.
   */
  private async endSelfSignIn(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    row: RawSessionRow,
    reason: string,
  ): Promise<string> {
    const open = (
      await client.query<{ id: string; reservation_id: string }>(
        "SELECT id,reservation_id FROM action_intents WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND auth_session_id=$4 AND outcome='pending' FOR UPDATE",
        [scope.projectId, row.run_id, row.task_id, row.id],
      )
    ).rows;
    for (const intent of open) {
      await this.coordinator.settleIn(
        client,
        scope,
        proof,
        intent.reservation_id,
        // No session/case actions for task-local sign-in, even on cleanup.
        // settleIn('unknown') uses the original (empty) reservation; old
        // in-flight reservations still conservatively settle as reserved.
        {},
        'unknown',
      );
      await client.query(
        "UPDATE action_intents SET outcome='unknown',execution_state='completed' WHERE id=$1",
        [intent.id],
      );
      await client.query(
        `UPDATE steps SET document=document||'{"status":"unknown","summary":"Auth unknown"}'::jsonb
         WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND action_id=$4`,
        [scope.projectId, row.run_id, row.task_id, intent.id],
      );
    }
    const signedIn =
      reason === 'signed_in' &&
      open.length === 0 &&
      Boolean(
        (
          await client.query(
            "SELECT 1 FROM auth_success_gates WHERE project_id=$1 AND auth_session_id=$2 AND result='passed' LIMIT 1",
            [scope.projectId, row.id],
          )
        ).rowCount,
      );
    if (reason === 'signed_in' && !signedIn)
      throw new StorageError('POLICY_DENIED');
    const sharing = (
      await client.query<{ sharing_policy: string }>(
        `SELECT document->>'sharingPolicy' AS sharing_policy
         FROM auth_profile_versions WHERE project_id=$1 AND auth_profile_id=$2 AND version=$3`,
        [scope.projectId, row.auth_profile_id, row.auth_profile_version],
      )
    ).rows[0]?.sharing_policy;
    if (signedIn && sharing === 'exclusive_run')
      await client.query(
        "UPDATE auth_profile_run_locks SET phase='granted' WHERE project_id=$1 AND auth_session_id=$2 AND status='held'",
        [scope.projectId, row.id],
      );
    else if (signedIn && sharing === 'shared_state')
      await client.query(
        "UPDATE auth_profile_run_locks SET status='released',released_at=clock_timestamp(),release_reason='shared_state_signed_in' WHERE project_id=$1 AND auth_session_id=$2 AND status='held'",
        [scope.projectId, row.id],
      );
    // Failed/cancelled attempts keep the in-flight row until the durable
    // result/interrupt transaction records its outcome and releases it.
    return reason;
  }

  /** A task's self sign-in authority ends with the task: session and lock. */
  async endTaskSignIn(
    client: PoolClient,
    projectId: string,
    taskId: string,
    reason: string,
  ): Promise<void> {
    await client.query(
      "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason=$3 WHERE project_id=$1 AND task_id=$2 AND purpose='initializer' AND status IN ('allocated','active')",
      [projectId, taskId, reason],
    );
    await client.query(
      `UPDATE auth_profile_run_locks l SET status='released',released_at=clock_timestamp(),release_reason=$3
       FROM auth_execution_sessions s
       WHERE s.id=l.auth_session_id AND l.project_id=$1 AND s.task_id=$2 AND l.status='held'`,
      [projectId, taskId, reason],
    );
  }
}
