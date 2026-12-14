import { sanitizeText } from '@localqa/browser';
import { taskFailure, TRANSIENT_REPRODUCTION_FAILURES } from '@localqa/domain';
import { createHash, randomUUID } from 'node:crypto';
import { SessionAgent, type SessionContext } from './session-agent.js';
import { preservesPartialProgress } from './run-outcome.js';
import { parseSessionDecision } from './session-planning.js';
import { linkMergedFindingEvidence } from './session-findings.js';
import { parseAgentReport, verdictFromReport } from './agent-report.js';
import {
  graceDeadline,
  graceEligibleRun,
  REPRODUCTION_BUDGET_GRACE_SECONDS,
} from './reproduction-grace.js';
import { cleanDecisionNote, safeWriteText } from './decision-note.js';
import {
  makeExplorerWriteRefusal,
  readExplorerWriteRefusals,
} from './session-schemas.js';
import { reproductionRecordingIn } from './reproduction-recording-store.js';
import { settledStep } from './step-settlement.js';
import {
  businessWriteLabel,
  caseWriteHoldNote,
  readCaseWriteHolds,
  readFindingWriteHolds,
  writeReconciliationNote,
  resolveFindingGroups,
  WRITE_HOLD_POLL_MS,
  WRITE_HOLD_WAIT_MS,
  type CaseWriteHold,
} from './write-safety.js';
import {
  actionDenied,
  classifyBusinessWriteTarget,
  evaluateTargetGrant,
  type BusinessWriteKind,
} from './action-grant.js';
import { createRegressionPlan } from './regression-plan.js';
import { AuthStateService, type AuthStateRef } from './auth-state-service.js';
import { AuthOtpService, expirePrivateOtpInput } from './auth-otp.js';
import { readRunAuthProfile, readSavedAuthValues } from './auth-profile.js';
import { inputValueOf, matchesSavedCredential } from './signed-out-input.js';
import {
  AuthImportService,
  type AuthImportGrant,
  type AuthImportReceipt,
  type AuthImportOutcome,
} from './auth-import-service.js';
import {
  AuthExecutionManager,
  AuthSignInContentionError,
  authProfileLoginBreakerOpen,
  isInvalidCredentialLoginFailure,
  openAuthProfileLoginBreaker,
  AUTH_PROFILE_BREAKER_MESSAGE,
  signInKind,
  type AuthSessionBinding,
} from './auth-execution.js';
import {
  AuthActionsManager,
  type AuthActionRequest,
  type AuthPermit,
  type AuthExecutionReceipt,
  type AuthActionOutcome,
} from './auth-actions.js';
import type { PoolClient } from 'pg';
import {
  isActionDenialCode,
  parseContract,
  type Run,
  type RunConfig,
  type RunCreate,
  type Task,
  type Lease,
  type BudgetUsed,
  type BudgetLimits,
  type CaseDefinition,
  type Finding,
  type Artifact,
  type BrowserSnapshot,
  type Step,
  type ToolCall,
  type CriterionResult,
  type InputRequest,
  type AuthProfile,
  type ActionResult,
  type CredentialMaterial,
  type SessionConclusion,
  type TaskRecording,
} from '@localqa/contracts';
import {
  Database,
  DatabaseUnavailableError,
  StorageError,
  authorize,
  requireAdmin,
  audit,
  runDTO,
  appendEvent,
  hashToken,
  hashPayload,
  reconcileExpiredOtpInputs,
  reconcileStaleModelOutageWaits,
  startHeldModelOutageWaits,
  isLocalRecovery,
  isLocalRecoveryStop,
  localRecoveryOpen,
  pulseActiveTime,
  hasExpiredPendingInput,
  pendingInputExpired,
  SecretVault,
  claimTask,
  LeaseRepository,
  type Actor,
  type WorkerScope,
  type LeaseProof,
  NO_WRITE_OBSERVED_SUMMARY,
  settleActionIntent,
} from '@localqa/storage';
import {
  DomainError,
  EMPTY_USED,
  TERMINAL,
  transition,
  completion,
  reserve,
  displayUrl,
  validateTarget,
  validateBrowserTool,
  taskKey,
  criteriaHash,
  smokeCase,
  verdictStatus,
  type Counters,
} from '@localqa/domain';

/** A plan outline line as a person reads it: "Navigate <url>" is internal. */
function readableStep(step: string): string {
  return step.startsWith('Navigate ') ? `打开 ${step.slice(9)}` : step;
}

export type Stage =
  | 'preflight'
  | 'auth'
  | 'explore'
  | 'plan'
  | 'execute'
  | 'reproduce'
  | 'finalize'
  | 'recover';
/** Provider/transport failures that are safe to retry for control tasks. */
const TRANSIENT_CONTROL_FAILURES = new Set([
  'MODEL_TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'RATE_LIMITED',
]);
/** Control-task attempts per planning round/finalization, the first included. */
const CONTROL_TASK_ATTEMPT_LIMIT = 4;
/** Backoff before retries 1, 2, and 3 (four total attempts at most). */
const CONTROL_TASK_RETRY_DELAYS_SECONDS = [20, 60, 180] as const;
// Retain the old exported names for consumers of the planner retry policy.
export const PLAN_ATTEMPT_LIMIT = CONTROL_TASK_ATTEMPT_LIMIT;
export const PLAN_RETRY_DELAYS_SECONDS = CONTROL_TASK_RETRY_DELAYS_SECONDS;
export function isRunStopping(reason: Run['terminationReason']): boolean {
  return reason === 'budget_limit' || isLocalRecoveryStop(reason);
}
export interface JobRow {
  id: string;
  project_id: string;
  run_id: string;
  case_id: string | null;
  unique_key: string;
  role: Task['role'];
  status: Task['status'];
  document: Task;
  fencing_token: string;
  context_version: number;
  worker_id: string | null;
  lease_until: Date | null;
  result: Record<string, unknown> | null;
  result_hash: string | null;
}
type ReproductionFailure = { code: string; detail: string };
type ReproductionFinding = { id: string; document: Finding };
type ReproductionRetry = { deadlineMs?: number };
type RetryAdmission = ReproductionRetry & {
  sourceTaskId: string;
  findingId: string;
  caseId: string;
  probe?: true;
  denied?: 'unknown' | 'expired';
};
type ReproductionReceipt = {
  taskId: string;
  fence: string;
  cleaned?: true;
  retry?: ReproductionRetry;
  closed?: true;
};
const DEFER_REPRODUCTION_REPORT = new Error('Reproduction dispatch pending');
export const PREFETCH_RETRY = new DatabaseUnavailableError(
  'Prefetched coordinator data became stale',
);

function reproductionTarget(job: JobRow): string | undefined {
  // The low-level completion route can replace result JSON, but not the key.
  return job.role === 'reproducer' && job.case_id
    ? /^[\da-f-]{36}:reproducer:reproduce:([\da-f-]{36}):v\d+:\d+$/i.exec(
        job.unique_key,
      )?.[1]
    : undefined;
}

function hasReproductionSuccessor(job: JobRow, jobs: readonly JobRow[]) {
  const findingId = reproductionTarget(job);
  return (
    !!findingId &&
    jobs.some(
      (next) =>
        next.case_id === job.case_id &&
        next.document.attempt > job.document.attempt &&
        reproductionTarget(next) === findingId,
    )
  );
}

type FinalizeCaseRow = {
  id: string;
  status:
    'passed' | 'issue_found' | 'blocked' | 'inconclusive' | 'not_run' | null;
  started: boolean;
};
type FinalizationPrefetch = {
  eventSeq: string;
  version: number;
  status: Run['status'];
  phase: Run['phase'];
  terminationReason: Run['terminationReason'];
  valid: boolean;
  summaryRows: FinalizeCaseRow[] | null;
  workerFailureUnresolved: boolean | null;
};
type FinalizerWriteWait = {
  contextVersion: number;
  fencingToken: number;
  deadlineMs: number;
  conclusion: SessionConclusion;
};

/** A deferred report stores only its validated, redacted conclusion. */
function redactedConclusion(input: unknown, parked = false): SessionConclusion {
  const conclusion = parseContract('SessionConclusion', input);
  const redact = (text: string, max: number) =>
    safeWriteText(text, max, parked);
  const overview = redact(conclusion.overview, 4000).trim();
  return parseContract('SessionConclusion', {
    overview: overview || '总结内容不可用；请以系统记录的用例结果和证据为准。',
    caseComments: conclusion.caseComments.map(({ caseId, comment }) => ({
      caseId,
      comment: redact(comment, 1000),
    })),
    coverageGaps: conclusion.coverageGaps.map((gap) => redact(gap, 1000)),
  });
}

type StoppedRecordingJobRow = JobRow & {
  finished_at: Date | null;
  run_status: Run['status'];
  run_termination_reason: Run['terminationReason'];
  recording_now: Date;
};
/** Bytes are written by ArtifactStore before this metadata transaction. */
export interface StoppedRecordingArtifact {
  artifact: Artifact;
  bytes: Uint8Array;
}
export interface Work {
  run: Run;
  task: Task;
  stage: Stage;
  targetUrl: string;
  /** TLS trust comes only from the run's frozen environment version. */
  tlsPolicy: 'strict' | 'allow_self_signed';
  contextId: string;
  /** Server-verified current auth state, never supplied by a model or caller. */
  authStateId: string | null;
  /** One bounded task requeue after read-only auth-expiry evidence. */
  authExpiryReadRecovery?: {
    count: number;
    failure: {
      method: 'GET' | 'HEAD' | 'POST';
      path: string;
      status: 401 | 403;
    };
  };
  attemptId: string | null;
  definition: CaseDefinition | null;
  regressionPlan?: ReturnType<typeof createRegressionPlan>;
  findingId: string | null;
  /** For a reproducer: the suspected bug it independently re-checks. */
  finding?: import('@localqa/contracts').Finding | null;
  /**
   * Mo-style session agent of a login-bound run: it signs in inside its own
   * browser before its work. No run-level state is captured or imported.
   */
  signIn?: boolean;
  /** The child is the single run leader that should publish shared auth state. */
  captureSharedState?: boolean;
  /** The child was atomically requeued while another task publishes shared state. */
  deferredAuthState?: true;
  /** The bounded wait for a shared-state publisher was exhausted. */
  authStateWaitExpired?: true;
  /** A session explorer of a login-bound run: it explores signed out. */
  withoutSignIn?: boolean;
  /** Scrubbed, bounded session test objective summary for directed exploration. */
  sessionObjective?: string;
  session?: SessionContext;
}
export interface Reservation {
  regressionSource?: import('@localqa/contracts').RegressionStepSource;
  id: string;
  requestId: string;
  amount: Counters;
}
export interface ActionGrant {
  id: string;
  step: Step;
  reservation: Reservation;
  call: ToolCall;
  /** Set by the server from the owned observation, never by tool arguments. */
  businessWriteKind?: BusinessWriteKind;
}
export interface CoordinatorOptions {
  db: Database;
  serviceActor: Actor;
  vault: SecretVault;
  platformSlots?: number;
  projectSlots?: number;
  /** Planner/finalizer tasks that may run at once across the platform. */
  controlSlots?: number;
  protectedOrigins?: readonly string[];
}
export class Coordinator {
  readonly sessions: SessionAgent;
  readonly db: Database;
  readonly serviceActor: Actor;
  readonly vault: SecretVault;
  readonly leases: LeaseRepository;
  readonly authExecution: AuthExecutionManager;
  readonly authActions: AuthActionsManager;
  readonly authStateService: AuthStateService;
  readonly authOtp: AuthOtpService;
  readonly authImportService: AuthImportService;
  readonly platformSlots: number;
  readonly projectSlots: number;
  readonly controlSlots: number;
  readonly protectedOrigins: readonly string[];
  private readonly reproductionReportGates = new WeakMap<PoolClient, string>();
  private readonly finalizationPrefetches = new WeakMap<
    PoolClient,
    Map<string, FinalizationPrefetch>
  >();
  private readonly finalizationRetries = new Map<
    string,
    {
      reason: NonNullable<Run['terminationReason']>;
      status: 'completed' | 'cancelled';
      expectedRunStatus: Run['status'];
      expectedPhase: Run['phase'];
      expectedTerminationReason: Run['terminationReason'];
    }
  >();

  constructor(options: CoordinatorOptions) {
    this.sessions = new SessionAgent(this);
    this.db = options.db;
    this.serviceActor = options.serviceActor;
    this.vault = options.vault;
    this.leases = new LeaseRepository(this.db, this.serviceActor);
    this.authExecution = new AuthExecutionManager(this);
    this.authActions = new AuthActionsManager(this);
    this.authStateService = new AuthStateService(this);
    this.authOtp = new AuthOtpService(this);
    this.authImportService = new AuthImportService(this);
    this.platformSlots = options.platformSlots ?? 4;
    this.projectSlots = options.projectSlots ?? 4;
    this.controlSlots = options.controlSlots ?? 1;
    this.protectedOrigins = options.protectedOrigins ?? [];
    if (
      !Number.isSafeInteger(this.platformSlots) ||
      this.platformSlots < 1 ||
      !Number.isSafeInteger(this.projectSlots) ||
      this.projectSlots < 1
    )
      throw new DomainError('VALIDATION_ERROR');
  }
  async tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.db.actor(this.serviceActor, async (client) => {
      try {
        await requireAdmin(client);
        try {
          return await work(client);
        } catch (error) {
          if (error instanceof Error && error === PREFETCH_RETRY) throw error;
          if (error instanceof DomainError) {
            // Preserve the codes the rest of the system acts on. Action-ledger
            // refusals (stale snapshot, hidden input, saved credential, ...)
            // must reach the dispatcher unchanged: rewriting them to
            // VALIDATION_ERROR turned a recoverable refusal into a case-ending
            // infrastructure error.
            const preserved =
              isActionDenialCode(error.code) ||
              error.code === 'BUDGET_EXCEEDED' ||
              error.code === 'VALIDATION_ERROR';
            if (!preserved)
              // Constant codes only: never the message, which may carry content.
              console.warn(
                JSON.stringify({
                  event: 'coordinator.tx.rewritten',
                  from: error.code,
                  to: 'VALIDATION_ERROR',
                }),
              );
            throw new StorageError(
              preserved
                ? (error.code as 'VALIDATION_ERROR')
                : 'VALIDATION_ERROR',
            );
          }
          throw error;
        }
      } finally {
        // A tick's prefetched finalization snapshot is transaction-local. A
        // pooled client may be reused after COMMIT/ROLLBACK.
        this.finalizationPrefetches.delete(client);
      }
    });
  }
  async start(
    actor: Actor,
    input: RunCreate,
    config: RunConfig,
    idempotencyKey: string,
    trustedCases: CaseDefinition[] = [],
  ): Promise<Run> {
    const data = parseContract('RunCreate', input);
    const effective = parseContract('RunConfig', {
      ...config,
      budget: { ...config.budget, ...data.budget },
    });
    validateTarget(
      data.targetUrl,
      effective.allowedOrigins,
      this.protectedOrigins,
    );
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new StorageError('VALIDATION_ERROR');
    // Server-generated case/run identities change on a retry. Bind idempotency
    // to the ordered frozen definitions, including their source version data.
    const stableCases = trustedCases.map(
      ({ id: _caseId, runId: _runId, ...definition }) => definition,
    );
    const executionMode = trustedCases.some((c) => c.regression)
      ? 'regression'
      : 'smoke';
    if (
      executionMode === 'regression' &&
      trustedCases.some((c) => !c.regression)
    )
      throw new StorageError('VALIDATION_ERROR');
    const bodyHash = hashPayload({
      data,
      effective,
      trustedCases: stableCases,
    });
    return this.db.actor(actor, async (client) => {
      await authorize(client, data.projectId, 'run');
      if (
        (
          await client.query('SELECT status FROM projects WHERE id=$1', [
            data.projectId,
          ])
        ).rows[0].status === 'archived'
      )
        throw new StorageError('PROJECT_ARCHIVED');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`${data.projectId}:${actor.userId}:${idempotencyKey}`],
      );
      const old = (
        await client.query(
          'SELECT body_hash,result_id FROM request_idempotency WHERE project_id=$1 AND actor_id=$2 AND route=$3 AND key=$4',
          [data.projectId, actor.userId, 'T05/run', idempotencyKey],
        )
      ).rows[0];
      if (old) {
        if (old.body_hash !== bodyHash)
          throw new StorageError('IDEMPOTENCY_CONFLICT');
        return runDTO(client, data.projectId, old.result_id);
      }
      // Admission under the same global lock as lease claim. Already queued work
      // remains queued; a new request when all browser slots are leased receives
      // the contract's 429 instead of an apparently accepted, unbounded queue.
      // This is the API/run-creation side of the mutex: it holds one connection
      // for the duration of one short claim transaction (the worker's claim loop
      // uses try-lock and never queues here), so it cannot starve the pool.
      await client.query('SELECT pg_advisory_xact_lock(741005)');
      const slots = (
        await client.query<{ total: number; project: number }>(
          "SELECT count(*)::integer AS total,count(*) FILTER(WHERE b.project_id=$1)::integer AS project FROM budget_reservations b JOIN jobs j ON j.project_id=b.project_id AND j.run_id=b.run_id AND j.id=b.task_id WHERE b.kind='concurrency' AND b.status='reserved' AND j.status='running' AND j.role NOT IN ('coordinator','finalizer')",
          [data.projectId],
        )
      ).rows[0]!;
      if (
        slots.total >= this.platformSlots ||
        slots.project >= this.projectSlots
      )
        throw new StorageError('RATE_LIMITED');
      const id = trustedCases[0]?.runId ?? randomUUID();
      const now = new Date().toISOString();
      let run = parseContract('Run', {
        id,
        projectId: data.projectId,
        creatorId: actor.userId,
        targetUrl: displayUrl(data.targetUrl),
        status: 'queued',
        phase: 'preflight',
        completion: 'none',
        terminationReason: null,
        contextVersion: 1,
        version: 1,
        effectiveConfig: effective,
        executionMode,
        budgetUsed: EMPTY_USED,
        createdAt: now,
        updatedAt: now,
      });
      let secretId: string | null = null;
      if (new URL(data.targetUrl).search) {
        secretId = randomUUID();
        const e = this.vault.encrypt(data.targetUrl, {
          projectId: data.projectId,
          secretId,
          purpose: 'run_url',
        });
        await client.query(
          "INSERT INTO secrets(id,project_id,name,purpose) VALUES($1,$2,'Run URL','run_url')",
          [secretId, data.projectId],
        );
        await client.query(
          'INSERT INTO secret_versions(id,project_id,secret_id,version,ciphertext,nonce,auth_tag,key_version) VALUES($1,$2,$3,1,$4,$5,$6,$7)',
          [
            randomUUID(),
            data.projectId,
            secretId,
            e.ciphertext,
            e.nonce,
            e.authTag,
            e.keyVersion,
          ],
        );
      }
      await client.query(
        "INSERT INTO runs(id,project_id,creator_id,display_url,raw_url_secret_id,raw_url_secret_version,status,phase,completion,termination_reason,effective_config,budget_used,environment_id,environment_version,auth_profile_id,auth_profile_version,created_at,updated_at,execution_mode) VALUES($1,$2,$3,$4,$5,$6,'queued','preflight','none',NULL,$7,$8,$9,$10,$11,$12,$13,$13,$14)",
        [
          id,
          data.projectId,
          actor.userId,
          run.targetUrl,
          secretId,
          secretId ? 1 : null,
          effective,
          EMPTY_USED,
          data.environmentId ?? null,
          effective.environmentVersion,
          data.authProfileId ?? null,
          effective.authProfileVersion,
          now,
          executionMode,
        ],
      );
      for (const [role, binding] of Object.entries(effective.models))
        await client.query(
          'INSERT INTO run_model_bindings(project_id,run_id,role,profile_id,version) VALUES($1,$2,$3,$4,$5)',
          [data.projectId, id, role, binding.profileId, binding.version],
        );
      for (const knowledge of effective.knowledgeVersionIds)
        await client.query(
          'INSERT INTO run_knowledge_bindings(project_id,run_id,knowledge_version_id) VALUES($1,$2,$3)',
          [data.projectId, id, knowledge],
        );
      await client.query(
        'INSERT INTO run_budgets(project_id,run_id,limits,used) VALUES($1,$2,$3,$4)',
        [data.projectId, id, effective.budget, EMPTY_USED],
      );
      await appendEvent(client, data.projectId, id, 'run.updated', run);
      if (trustedCases.length > effective.budget.maxCases)
        throw new StorageError('BUDGET_EXCEEDED');
      for (const item of trustedCases) {
        const c = parseContract('CaseDefinition', item);
        if (
          c.runId !== id ||
          c.projectId !== data.projectId ||
          (!c.regression &&
            c.criteria.some(
              (k) =>
                k.sourceKind !== 'generic_smoke' &&
                (k.sourceKind !== 'user_spec' ||
                  k.sourceRef !== `brief:${hashPayload(data.brief ?? '')}`),
            ))
        )
          throw new StorageError('VALIDATION_ERROR');
        if (c.regression) {
          const source = (
            await client.query(
              'SELECT document,sha256,review_status FROM saved_case_versions WHERE project_id=$1 AND id=$2 FOR SHARE',
              [c.projectId, c.regression.sourceVersionId],
            )
          ).rows[0];
          if (
            !source ||
            source.review_status !== 'approved' ||
            source.sha256 !== c.regression.sourceDocumentSha256 ||
            hashPayload(source.document) !==
              (c.regression.snapshotDocumentSha256 ??
                c.regression.sourceDocumentSha256) ||
            hashPayload(source.document) !== hashPayload(c.regression.document)
          )
            throw new StorageError('VALIDATION_ERROR');
          const env = await this.regressionEnvironment(client, run);
          const plan = createRegressionPlan(c.regression, {
            projectId: c.projectId,
            allowedOrigins: effective.allowedOrigins,
            env,
            maxExpandedSteps: effective.budget.maxActionsPerCase,
          });
          for (const entry of plan.steps)
            if (entry.step.kind === 'navigate')
              validateTarget(
                entry.step.url,
                effective.allowedOrigins,
                this.protectedOrigins,
              );
          if (hashPayload(plan.criteria) !== hashPayload(c.criteria))
            throw new StorageError('VALIDATION_ERROR');
        }
        await this.insertCase(client, c);
      }
      if (executionMode === 'smoke' && !trustedCases.length)
        await this.sessions.initialize(client, run, data.brief ?? '');
      if (effective.taskIntent === 'plan') {
        run = await this.change(client, run, 'running', 'plan');
        await this.sessions.advance(client, run, []);
      } else {
        await this.enqueue(
          client,
          run,
          'coordinator',
          'preflight',
          'prepare',
          null,
          1,
        );
      }
      await audit(client, 'run.created', id, data.projectId);
      await client.query(
        "INSERT INTO request_idempotency(project_id,actor_id,route,key,body_hash,result_id,expires_at) VALUES($1,$2,'T05/run',$3,$4,$5,clock_timestamp()+interval '24 hours')",
        [data.projectId, actor.userId, idempotencyKey, bodyHash, id],
      );
      return run;
    });
  }
  async insertCase(client: PoolClient, c: CaseDefinition): Promise<void> {
    await client.query(
      'INSERT INTO run_cases(id,project_id,run_id,document,criteria_hash) VALUES($1,$2,$3,$4,$5)',
      [c.id, c.projectId, c.runId, c, criteriaHash(c)],
    );
    if (c.regression)
      await client.query(
        'INSERT INTO run_case_regression_bindings(project_id,run_id,case_id,source_version_id,source_sha256,binding) VALUES($1,$2,$3,$4,$5,$6)',
        [
          c.projectId,
          c.runId,
          c.id,
          c.regression.sourceVersionId,
          c.regression.sourceDocumentSha256,
          c.regression,
        ],
      );
    await appendEvent(client, c.projectId, c.runId, 'case.created', c);
  }
  async regressionEnvironment(
    client: PoolClient,
    run: Run,
  ): Promise<Record<string, string>> {
    const row = (
      await client.query(
        'SELECT environment_id FROM runs WHERE id=$1 AND project_id=$2',
        [run.id, run.projectId],
      )
    ).rows[0];
    if (!row?.environment_id) return { BASE_URL: run.targetUrl };
    const version = (
      await client.query(
        'SELECT document FROM environment_versions WHERE project_id=$1 AND environment_id=$2 AND version=$3',
        [
          run.projectId,
          row.environment_id,
          run.effectiveConfig.environmentVersion,
        ],
      )
    ).rows[0];
    if (!version) throw new StorageError('VERSION_CONFLICT');
    return { BASE_URL: parseContract('Environment', version.document).baseUrl };
  }
  async enqueue(
    client: PoolClient,
    run: Run,
    role: Task['role'],
    stage: Stage,
    target: string,
    caseId: string | null,
    attempt = 1,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    if (role === 'finalizer') this.checkReproductionReportGate(client, run);
    const key = taskKey(
      run.id,
      role,
      `${stage}:${target}`,
      attempt,
      run.contextVersion,
    );
    const task = parseContract('Task', {
      id: randomUUID(),
      runId: run.id,
      role,
      status: 'queued',
      caseId,
      attempt,
      summary: stage,
      elapsedSeconds: 0,
    });
    const row = await client.query(
      'INSERT INTO jobs(id,project_id,run_id,case_id,unique_key,role,attempt,document,result) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(unique_key) DO NOTHING RETURNING id',
      [
        task.id,
        run.projectId,
        run.id,
        caseId,
        key,
        role,
        attempt,
        task,
        { stage, ...extra },
      ],
    );
    if (row.rowCount)
      await appendEvent(client, run.projectId, run.id, 'task.updated', task);
    return (
      row.rows[0]?.id ??
      (
        await client.query(
          'SELECT id FROM jobs WHERE unique_key=$1 AND project_id=$2',
          [key, run.projectId],
        )
      ).rows[0].id
    );
  }
  private async startApprovedRegression(
    client: PoolClient,
    run: Run,
  ): Promise<Run> {
    const cases = (
      await client.query<{ document: CaseDefinition }>(
        'SELECT document FROM run_cases WHERE project_id=$1 AND run_id=$2 ORDER BY id',
        [run.projectId, run.id],
      )
    ).rows;
    if (!cases.length || cases.some((row) => !row.document.regression))
      throw new StorageError('VALIDATION_ERROR');
    run = await this.change(client, run, 'running', 'execute');
    for (const { document: c } of cases)
      await this.enqueue(
        client,
        run,
        'executor',
        'execute',
        `${c.id}:v${c.version}`,
        c.id,
        1,
      );
    return run;
  }

  /**
   * Trusted frozen smoke cases already contain the authoritative assertions.
   * Avoid redundant AI exploration and planning before executing them.
   */
  private async startSmokeAfterAuth(
    client: PoolClient,
    run: Run,
  ): Promise<Run> {
    const cases = (
      await client.query<{ document: CaseDefinition }>(
        'SELECT document FROM run_cases WHERE project_id=$1 AND run_id=$2 ORDER BY id',
        [run.projectId, run.id],
      )
    ).rows.map(({ document }) => document);
    if (cases.length) {
      if (cases.some((c) => c.regression))
        throw new StorageError('VALIDATION_ERROR');
      run = await this.change(client, run, 'running', 'execute');
      for (const c of cases) {
        const entryUrl = c.outline[0]?.startsWith('Navigate ')
          ? c.outline[0].slice(9)
          : run.targetUrl;
        validateTarget(
          entryUrl,
          run.effectiveConfig.allowedOrigins,
          this.protectedOrigins,
        );
        await this.enqueue(
          client,
          run,
          'executor',
          'execute',
          `${c.id}:v${c.version}`,
          c.id,
          1,
          { entryUrl },
        );
      }
      return run;
    }
    run = await this.change(client, run, 'running', 'explore');
    if (await this.sessions.read(client, run))
      await this.sessions.advance(client, run, []);
    else await this.enqueue(client, run, 'explorer', 'explore', 'entry', null);
    return run;
  }

  /** Approved regression keeps its run-level sign-in and imported state. */
  async startRegressionAfterPreflight(
    client: PoolClient,
    run: Run,
    finalizationPrefetch?: FinalizationPrefetch,
  ): Promise<Run> {
    const bound = (
      await client.query<{ document: unknown; revoked: boolean }>(
        `SELECT v.document,p.revoked FROM runs r
         JOIN auth_profiles p ON p.project_id=r.project_id
           AND p.id=r.auth_profile_id
         JOIN auth_profile_versions v ON v.project_id=r.project_id
           AND v.auth_profile_id=p.id AND v.version=r.auth_profile_version
         WHERE r.project_id=$1 AND r.id=$2`,
        [run.projectId, run.id],
      )
    ).rows[0];
    if (
      run.effectiveConfig.authProfileVersion !== null &&
      (!bound || bound.revoked || !bound.document)
    ) {
      await this.finalize(
        client,
        run,
        'setup_failure',
        'completed',
        finalizationPrefetch,
      );
      return run;
    }
    const profile = bound ? parseContract('AuthProfile', bound.document) : null;
    if (profile && profile.status !== 'active') {
      await this.finalize(
        client,
        run,
        'setup_failure',
        'completed',
        finalizationPrefetch,
      );
      return run;
    }
    if (profile && profile.mode !== 'none') {
      run = await this.change(client, run, 'running', 'auth');
      await this.enqueue(client, run, 'executor', 'auth', 'initialize', null);
      return run;
    }
    return this.startApprovedRegression(client, run);
  }

  /**
   * A configured, non-anonymous smoke profile must first acquire a real
   * authenticated state; never skip auth and explore anonymously. A
   * Mo-style session has no run-level sign-in: each executor and reproducer
   * signs in inside its own browser (Work.signIn), so it goes straight on.
   */
  async startSmokeAfterPreflight(
    client: PoolClient,
    run: Run,
    finalizationPrefetch?: FinalizationPrefetch,
  ): Promise<Run> {
    // Session credentials are checked by each task's private sign-in; an edit
    // or revocation between preflight and dispatch must not fail the run.
    if (
      run.executionMode === 'smoke' &&
      (await this.sessions.read(client, run)) !== null
    ) {
      run = await this.change(client, run, 'running', 'auth');
      return this.startSmokeAfterAuth(client, run);
    }
    const bound = (
      await client.query<{ document: unknown; revoked: boolean }>(
        `SELECT v.document,p.revoked FROM runs r
         JOIN auth_profiles p ON p.project_id=r.project_id
           AND p.id=r.auth_profile_id
         JOIN auth_profile_versions v ON v.project_id=r.project_id
           AND v.auth_profile_id=p.id AND v.version=r.auth_profile_version
         WHERE r.project_id=$1 AND r.id=$2`,
        [run.projectId, run.id],
      )
    ).rows[0];
    if (
      run.effectiveConfig.authProfileVersion !== null &&
      (!bound || bound.revoked || !bound.document)
    ) {
      await this.finalize(
        client,
        run,
        'setup_failure',
        'completed',
        finalizationPrefetch,
      );
      return run;
    }
    const profile = bound ? parseContract('AuthProfile', bound.document) : null;
    if (profile && profile.status !== 'active') {
      await this.finalize(
        client,
        run,
        'setup_failure',
        'completed',
        finalizationPrefetch,
      );
      return run;
    }
    if (
      profile &&
      profile.mode !== 'none' &&
      !(await this.sessions.read(client, run))
    ) {
      if (run.executionMode !== 'smoke')
        throw new StorageError('POLICY_DENIED');
      run = await this.change(client, run, 'running', 'auth');
      await this.enqueue(client, run, 'executor', 'auth', 'initialize', null);
      return run;
    }
    run = await this.change(client, run, 'running', 'auth');
    return this.startSmokeAfterAuth(client, run);
  }

  async change(
    client: PoolClient,
    run: Run,
    status: Run['status'],
    phase = run.phase,
    reason = run.terminationReason,
    done = run.completion,
  ): Promise<Run> {
    if (phase === 'finalize') this.checkReproductionReportGate(client, run);
    transition(run, status, phase);
    await client.query(
      'UPDATE runs SET status=$3,phase=$4,termination_reason=$5,completion=$6,version=version+1,updated_at=clock_timestamp() WHERE project_id=$1 AND id=$2',
      [run.projectId, run.id, status, phase, reason, done],
    );
    const updated = await runDTO(client, run.projectId, run.id);
    if (phase !== run.phase)
      await appendEvent(client, run.projectId, run.id, 'phase.changed', {
        phase,
        contextVersion: run.contextVersion,
      });
    await appendEvent(client, run.projectId, run.id, 'run.updated', updated);
    return updated;
  }
  private async prefetchLeaseRun(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<{
    run: Run;
    runId: string;
    eventSeq: string;
    role: JobRow['role'];
    document: JobRow['document'];
    result: JobRow['result'];
  }> {
    const candidate = (
      await client.query<{
        run_id: string;
        event_seq: string;
        role: JobRow['role'];
        document: JobRow['document'];
        result: JobRow['result'];
      }>(
        `SELECT j.run_id,r.event_seq,j.role,j.document,j.result
         FROM jobs j
         JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id
           AND l.fencing_token=j.fencing_token
         JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
         WHERE j.project_id=$1 AND j.id=$2 AND j.worker_id=$3
           AND j.fencing_token=$4 AND j.status='running'
           AND j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp()
           AND l.released_at IS NULL AND l.token_hash=$5`,
        [
          scope.projectId,
          proof.taskId,
          scope.workerId,
          proof.fencingToken,
          hashToken(proof.leaseToken),
        ],
      )
    ).rows[0];
    if (!candidate) throw new StorageError('LEASE_EXPIRED');
    return {
      run: await runDTO(client, scope.projectId, candidate.run_id),
      runId: candidate.run_id,
      eventSeq: String(candidate.event_seq),
      role: candidate.role,
      document: candidate.document,
      result: candidate.result,
    };
  }
  async validateLease(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    allowStopping = false,
    finishing = false,
    runLock: 'update' | 'share' = 'update',
    prefetched?: Awaited<ReturnType<Coordinator['prefetchLeaseRun']>>,
  ): Promise<{ job: JobRow; run: Run }> {
    // Build the broad Run DTO before acquiring job/lease/run locks. Every
    // mutable authorization field is refreshed from narrow SQL after locking;
    // work() additionally checks the event watermark for its large context.
    const snapshot =
      prefetched ?? (await this.prefetchLeaseRun(client, scope, proof));
    const job = (
      await client.query<JobRow>(
        "SELECT j.* FROM jobs j JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id AND l.fencing_token=j.fencing_token WHERE j.project_id=$1 AND j.id=$2 AND j.worker_id=$3 AND j.fencing_token=$4 AND j.status='running' AND j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp() AND l.released_at IS NULL AND l.token_hash=$5 FOR UPDATE OF j,l",
        [
          scope.projectId,
          proof.taskId,
          scope.workerId,
          proof.fencingToken,
          hashToken(proof.leaseToken),
        ],
      )
    ).rows[0];
    if (!job || job.run_id !== snapshot.runId)
      throw new StorageError('LEASE_EXPIRED');
    const lockedRun = await client.query(
      `SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR ${runLock === 'share' ? 'SHARE' : 'UPDATE'}`,
      [scope.projectId, job.run_id],
    );
    if (!lockedRun.rowCount) throw new StorageError('LEASE_EXPIRED');
    if (finishing) await this.assertFinishLeaseLive(client, scope, proof);
    const current = (
      await client.query<{
        context_version: number;
        status: Run['status'];
        phase: Run['phase'];
        completion: Run['completion'];
        version: number;
        termination_reason: Run['terminationReason'];
        budget_used: BudgetUsed;
        event_seq: string;
      }>(
        `SELECT r.context_version,r.status,r.phase,r.completion,r.version,
                r.termination_reason,
                COALESCE(b.used,r.budget_used) AS budget_used,r.event_seq
         FROM runs r LEFT JOIN run_budgets b
           ON b.project_id=r.project_id AND b.run_id=r.id
         WHERE r.project_id=$1 AND r.id=$2`,
        [scope.projectId, job.run_id],
      )
    ).rows[0];
    if (!current) throw new StorageError('LEASE_EXPIRED');
    if (prefetched && current.event_seq !== prefetched.eventSeq)
      throw PREFETCH_RETRY;
    let run: Run = {
      ...snapshot.run,
      contextVersion: current.context_version,
      status: current.status,
      phase: current.phase,
      completion: current.completion,
      version: current.version,
      terminationReason: current.termination_reason,
      budgetUsed: current.budget_used,
    };
    if (run.contextVersion !== proof.contextVersion)
      throw new StorageError('LEASE_EXPIRED');
    if (allowStopping) return { job, run };
    if (run.status !== 'running') throw new StorageError('LEASE_EXPIRED');
    if (job.role === 'reproducer' && graceEligibleRun(run))
      run = await this.checkTimeBudget(client, run);
    if (isRunStopping(run.terminationReason)) {
      const budgetLimitedFinish =
        finishing &&
        run.terminationReason === 'budget_limit' &&
        ((job.role === 'executor' && job.document.summary === 'recover') ||
          (job.role === 'finalizer' && job.document.summary === 'finalize'));
      if (
        !budgetLimitedFinish &&
        !(await this.stoppedTaskMayFinish(client, run, job))
      )
        throw new StorageError(
          run.terminationReason === 'budget_limit' && !isLocalRecovery(job)
            ? 'BUDGET_EXCEEDED'
            : 'LEASE_EXPIRED',
        );
    } else if (
      !isLocalRecovery(job) &&
      run.budgetUsed.activeSeconds >=
        run.effectiveConfig.budget.maxActiveSeconds
    ) {
      throw new StorageError('BUDGET_EXCEEDED');
    }
    return { job, run };
  }
  private async assertFinishLeaseLive(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<Date> {
    // Job and lease are already locked. Waiting for the run lock can outlast
    // either expiry, even though the initial fencing check succeeded.
    const lease = (
      await client.query<{ active: boolean; now: Date }>(
        `SELECT j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp() AS active,
                clock_timestamp() AS now
         FROM jobs j JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id AND l.fencing_token=j.fencing_token
         WHERE j.project_id=$1 AND j.id=$2 AND j.fencing_token=$3 AND l.released_at IS NULL`,
        [scope.projectId, proof.taskId, proof.fencingToken],
      )
    ).rows[0];
    if (!lease?.active) throw new StorageError('LEASE_EXPIRED');
    return lease.now;
  }
  async claim(scope: WorkerScope, seconds = 45): Promise<Lease | null> {
    try {
      // Claim and slot bookkeeping must share one mutual-exclusion domain: the
      // advisory lock is held for the whole claim+bookkeep, so a second worker
      // cannot observe reserved=limit-1 and oversell slots.
      //
      // It must be a *try* lock: with BROWSER_SLOTS=25 a worker launches up to
      // 26 concurrent claim flights, and a blocking advisory lock would hold
      // those pooled connections while they queue. The pool then has no
      // connection left for heartbeats and model reservations of tasks that are
      // already running, which fail as SERVICE_UNAVAILABLE. Losing the race only
      // means this flight claims nothing; the caller's poll loop retries.
      let lease = null;
      await this.tx(async (client) => {
        const locked = (
          await client.query<{ locked: boolean }>(
            'SELECT pg_try_advisory_xact_lock(741005) AS locked',
          )
        ).rows[0]?.locked;
        if (!locked) return;
        const slots = (
          await client.query<{
            children: number;
            project: number;
            control: number;
          }>(
            "SELECT count(*) FILTER(WHERE j.role NOT IN ('coordinator','finalizer'))::int children,count(*) FILTER(WHERE j.role NOT IN ('coordinator','finalizer') AND b.project_id=$1)::int project,count(*) FILTER(WHERE j.role IN ('coordinator','finalizer'))::int control FROM budget_reservations b JOIN jobs j ON j.project_id=b.project_id AND j.run_id=b.run_id AND j.id=b.task_id WHERE b.kind='concurrency' AND b.status='reserved' AND j.status='running'",
            [scope.projectId],
          )
        ).rows[0]!;
        lease = await claimTask(
          client,
          scope,
          seconds,
          {
            children:
              slots.children < this.platformSlots &&
              slots.project < this.projectSlots,
            control: slots.control < this.controlSlots,
          },
          true,
        );
        if (!lease) return;
        const run = await runDTO(client, scope.projectId, lease.task.runId);
        if (run.status === 'queued') await this.change(client, run, 'running');
        await client.query(
          "INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status) VALUES($1,$2,$3,$4,$5,$6,'concurrency','{}','reserved')",
          [
            randomUUID(),
            scope.projectId,
            run.id,
            lease.task.id,
            randomUUID(),
            lease.fencingToken,
          ],
        );
        await this.pulse(client, run.projectId, run.id);
      });
      return lease;
    } catch (error) {
      if (error instanceof StorageError && error.code === 'RATE_LIMITED')
        return null;
      throw error;
    }
  }
  /** Same bound profile, latest for self sign-in; never returns secrets. */
  async authProfile(
    scope: WorkerScope,
    proof: LeaseProof,
    versionPolicy: 'task' | 'frozen' = 'task',
  ): Promise<AuthProfile | null> {
    return this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof);
      return readRunAuthProfile(
        client,
        run,
        versionPolicy === 'task' &&
          (await signInKind(this, client, job, run)) === 'self',
        proof,
      );
    });
  }
  async allocateAuthSession(
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<AuthSessionBinding> {
    const binding = await this.tx(async (client) => {
      try {
        return await this.authExecution.allocateAuthSession(
          client,
          scope,
          proof,
        );
      } catch (error) {
        if (!(error instanceof AuthSignInContentionError)) throw error;
        const deleted = await client.query(
          `DELETE FROM auth_execution_sessions
           WHERE project_id=$1 AND id=$2 AND task_id=$3
             AND fencing_token=$4 AND status='allocated'`,
          [scope.projectId, error.sessionId, proof.taskId, proof.fencingToken],
        );
        if (deleted.rowCount !== 1)
          throw new StorageError('SERVICE_UNAVAILABLE');
        if (error.scopeCreated) {
          const scopeCleanup = await client.query(
            `DELETE FROM run_auth_scopes c
             WHERE c.project_id=$1
               AND c.run_id=(SELECT j.run_id FROM jobs j
                             WHERE j.project_id=$1 AND j.id=$2)
               AND c.context_version=$3 AND c.auth_epoch=1
               AND c.status='initializing'
               AND NOT EXISTS (
                 SELECT 1 FROM auth_execution_sessions s
                 WHERE s.project_id=c.project_id AND s.run_id=c.run_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM run_auth_states a
                 WHERE a.project_id=c.project_id AND a.run_id=c.run_id
               )`,
            [scope.projectId, proof.taskId, proof.contextVersion],
          );
          if (scopeCleanup.rowCount !== 1)
            throw new StorageError('SERVICE_UNAVAILABLE');
        }
        // Keep the refusal ticket durable inside the account admission-lock
        // transaction; deferral callback order cannot alter FIFO placement.
        const updated = await client.query(
          `UPDATE jobs SET result=jsonb_set(
             COALESCE(result,'{}'::jsonb),'{signInRetry}',
             (CASE WHEN jsonb_typeof(result->'signInRetry')='object'
               THEN result->'signInRetry' ELSE '{}'::jsonb END)
             || jsonb_build_object(
               'lastCode','RATE_LIMITED','source','contention',
               'contentionSince',$5::text,'queuePosition',$6::integer,
               'contentionAvailableAt',$7::text,'admittedAt',NULL
             ),true)
           WHERE project_id=$1 AND id=$2 AND worker_id=$3
             AND fencing_token=$4 AND status='running'`,
          [
            scope.projectId,
            proof.taskId,
            scope.workerId,
            proof.fencingToken,
            error.contentionSince,
            error.queuePosition,
            error.retryAt,
          ],
        );
        if (updated.rowCount !== 1) throw new StorageError('LEASE_EXPIRED');
        return null;
      }
    });
    if (!binding) throw new StorageError('RATE_LIMITED');
    return binding;
  }
  issueAuthActivationTicket(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
  ): Promise<{ activationTicket: string }> {
    return this.tx((client) =>
      this.authExecution.issueAuthActivationTicket(
        client,
        scope,
        proof,
        sessionId,
      ),
    );
  }
  activateAuthSession(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    ticket: string,
  ): Promise<AuthSessionBinding> {
    return this.tx((client) =>
      this.authExecution.activateAuthSession(
        client,
        scope,
        proof,
        sessionId,
        ticket,
      ),
    );
  }
  allocateAuthImporterSession(
    scope: WorkerScope,
    proof: LeaseProof,
    authStateId: string,
  ): Promise<AuthSessionBinding> {
    return this.tx((client) =>
      this.authExecution.allocateAuthImporterSession(
        client,
        scope,
        proof,
        authStateId,
      ),
    );
  }
  grantAuthImport(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
  ): Promise<AuthImportGrant> {
    return this.tx((client) =>
      this.authImportService.grantImport(client, scope, proof, sessionId),
    );
  }
  prepareAuthImport(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
  ) {
    return this.tx((client) =>
      this.authImportService.prepare(client, scope, proof, sessionId, grantId),
    );
  }
  beginAuthImport(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
  ): Promise<AuthImportReceipt> {
    return this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof);
      await this.assertExternalWorkOpen(client, job, run);
      return this.authImportService.begin(
        client,
        scope,
        proof,
        sessionId,
        grantId,
      );
    });
  }
  recordAuthImport(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    receipt: AuthImportReceipt,
    outcome: AuthImportOutcome,
  ): Promise<void> {
    return this.tx((client) =>
      this.authImportService.record(
        client,
        scope,
        proof,
        sessionId,
        grantId,
        receipt,
        outcome,
      ),
    );
  }

  authSession(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
  ): Promise<AuthSessionBinding> {
    return this.tx((client) =>
      this.authExecution.authSession(client, scope, proof, sessionId),
    );
  }
  endAuthSession(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    reason?: string,
  ): Promise<AuthSessionBinding> {
    return this.tx((client) =>
      this.authExecution.endAuthSession(
        client,
        scope,
        proof,
        sessionId,
        reason,
      ),
    );
  }
  recordAuthObservation(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    snapshot: BrowserSnapshot,
  ): Promise<BrowserSnapshot> {
    return this.tx((client) =>
      this.authActions.recordAuthObservation(
        client,
        scope,
        proof,
        sessionId,
        snapshot,
      ),
    );
  }
  grantAuth(
    scope: WorkerScope,
    proof: LeaseProof,
    request: AuthActionRequest,
  ): Promise<AuthPermit> {
    return this.tx((client) =>
      this.authActions.grantAuth(client, scope, proof, request),
    );
  }
  beginAuthExecution(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
  ): Promise<AuthExecutionReceipt> {
    return this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof);
      await this.assertExternalWorkOpen(client, job, run);
      return this.authActions.beginAuthExecution(
        client,
        scope,
        proof,
        sessionId,
        grantId,
      );
    });
  }
  recordAuth(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    receipt: AuthExecutionReceipt,
    outcome: AuthActionOutcome,
  ): Promise<void> {
    return this.tx((client) =>
      this.authActions.recordAuth(
        client,
        scope,
        proof,
        sessionId,
        grantId,
        receipt,
        outcome,
      ),
    );
  }
  finishAuth(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    authStateId: string,
  ): Promise<void> {
    return this.tx((client) =>
      this.authStateService.finishAuth(
        client,
        scope,
        proof,
        sessionId,
        authStateId,
      ),
    );
  }
  authMaterial(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
  ): Promise<CredentialMaterial> {
    return this.tx((client) =>
      this.authStateService.authMaterial(client, scope, proof, sessionId),
    );
  }
  recordAuthCriterion(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    criterionResult: CriterionResult,
    snapshotId: string,
  ): Promise<{ gateId: string }> {
    return this.tx((client) =>
      this.authStateService.recordAuthCriterion(
        client,
        scope,
        proof,
        sessionId,
        criterionResult,
        snapshotId,
      ),
    );
  }
  issueCaptureGrant(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    gateId: string,
  ): Promise<{
    grant: import('@localqa/browser').AuthExportGrant;
    captureTicket: string;
  }> {
    return this.tx((client) =>
      this.authStateService.issueCaptureGrant(
        client,
        scope,
        proof,
        sessionId,
        gateId,
      ),
    );
  }
  beginAuthCapture(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    ticket: string,
  ): Promise<void> {
    return this.tx((client) =>
      this.authStateService.beginAuthCapture(
        client,
        scope,
        proof,
        sessionId,
        grantId,
        ticket,
      ),
    );
  }
  captureAuthState(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    ticket: string,
    state: import('@localqa/browser').ApprovedAuthState,
  ): Promise<AuthStateRef> {
    return this.tx((client) =>
      this.authStateService.captureAuthState(
        client,
        scope,
        proof,
        sessionId,
        grantId,
        ticket,
        state,
      ),
    );
  }
  captureAndFinishSharedAuthState(
    scope: WorkerScope,
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    ticket: string,
    state: import('@localqa/browser').ApprovedAuthState,
  ): Promise<AuthStateRef> {
    return this.tx((client) =>
      this.authStateService.captureAndFinishSharedState(
        client,
        scope,
        proof,
        sessionId,
        grantId,
        ticket,
        state,
      ),
    );
  }
  private async regressionLocatorKey(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    source: import('@localqa/contracts').RegressionStepSource,
    locator: import('@localqa/contracts').Locator,
    pageUrl: string,
  ): Promise<{
    key: string;
    fingerprint: string;
    runId: string;
    sourceVersionId: string;
  }> {
    const { run, job } = await this.validateLease(client, scope, proof);
    if (
      run.executionMode !== 'regression' ||
      !job.case_id ||
      !['execute', 'reproduce'].includes(String(job.document.summary)) ||
      locator.by !== 'role' ||
      !locator.name ||
      locator.value.length > 80 ||
      locator.name.length > 120
    )
      throw new StorageError('VALIDATION_ERROR');
    const origin = parseContract('Locator', locator);
    let page: URL;
    try {
      page = new URL(pageUrl);
    } catch {
      throw new StorageError('VALIDATION_ERROR');
    }
    if (!run.effectiveConfig.allowedOrigins.includes(page.origin))
      throw new StorageError('TARGET_NOT_ALLOWED');
    const stepSource = parseContract('RegressionStepSource', source);
    const binding = (
      await client.query<{ source_version_id: string; source_sha256: string }>(
        `SELECT source_version_id,source_sha256
         FROM run_case_regression_bindings
         WHERE project_id=$1 AND run_id=$2 AND case_id=$3`,
        [scope.projectId, run.id, job.case_id],
      )
    ).rows[0];
    if (!binding) throw new StorageError('VALIDATION_ERROR');
    const isolation = (
      await client.query<{
        environment_id: string | null;
        auth_profile_id: string | null;
      }>(
        'SELECT environment_id,auth_profile_id FROM runs WHERE project_id=$1 AND id=$2',
        [scope.projectId, run.id],
      )
    ).rows[0]!;
    const fingerprint = hashPayload({ role: origin.value, name: origin.name });
    const key = hashPayload({
      projectId: scope.projectId,
      sourceVersionId: binding.source_version_id,
      sourceSha256: binding.source_sha256,
      source: stepSource,
      locator: origin,
      environmentId: isolation.environment_id,
      environmentVersion: run.effectiveConfig.environmentVersion,
      authProfileId: isolation.auth_profile_id,
      authProfileVersion: run.effectiveConfig.authProfileVersion,
      allowedOrigins: run.effectiveConfig.allowedOrigins,
      actionPolicy: run.effectiveConfig.actionPolicy,
      targetOrigin: new URL(run.targetUrl).origin,
      pageLocation: page.href,
      cacheProtocolVersion: 2,
    });
    return {
      key,
      fingerprint,
      runId: run.id,
      sourceVersionId: binding.source_version_id,
    };
  }
  /** Hints never confer authority. A fresh browser snapshot must match the
   * expected unique role/name before using a newly minted NodeTarget. */
  async lookupRegressionLocator(
    scope: WorkerScope,
    proof: LeaseProof,
    source: import('@localqa/contracts').RegressionStepSource,
    locator: import('@localqa/contracts').Locator,
    pageUrl: string,
  ): Promise<string | null> {
    return this.tx(async (client) => {
      const { key, fingerprint } = await this.regressionLocatorKey(
        client,
        scope,
        proof,
        source,
        locator,
        pageUrl,
      );
      const row = (
        await client.query<{ fingerprint: string }>(
          `SELECT hint->>'fingerprint' AS fingerprint
           FROM regression_locator_hints
           WHERE project_id=$1 AND cache_key=$2
             AND expires_at>clock_timestamp()`,
          [scope.projectId, key],
        )
      ).rows[0];
      return row?.fingerprint === fingerprint ? fingerprint : null;
    });
  }
  /** A verified cache hit counts only after browser-side uniqueness/ownership
   * validation. Invalidated hints are deleted and never reported as hits. */
  async recordRegressionLocator(
    scope: WorkerScope,
    proof: LeaseProof,
    source: import('@localqa/contracts').RegressionStepSource,
    locator: import('@localqa/contracts').Locator,
    pageUrl: string,
    outcome: 'hit' | 'miss' | 'invalidated',
    resolved: boolean,
  ): Promise<void> {
    await this.tx(async (client) => {
      const item = await this.regressionLocatorKey(
        client,
        scope,
        proof,
        source,
        locator,
        pageUrl,
      );
      await client.query(
        `INSERT INTO run_locator_cache_stats(
           project_id,run_id,hits,misses,invalidated
         ) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(project_id,run_id) DO UPDATE SET
           hits=run_locator_cache_stats.hits+EXCLUDED.hits,
           misses=run_locator_cache_stats.misses+EXCLUDED.misses,
           invalidated=run_locator_cache_stats.invalidated+EXCLUDED.invalidated,
           updated_at=clock_timestamp()`,
        [
          scope.projectId,
          item.runId,
          outcome === 'hit' ? 1 : 0,
          outcome === 'miss' ? 1 : 0,
          outcome === 'invalidated' ? 1 : 0,
        ],
      );
      if (outcome === 'invalidated')
        await client.query(
          'DELETE FROM regression_locator_hints WHERE project_id=$1 AND cache_key=$2',
          [scope.projectId, item.key],
        );
      // Store only a hash of a statically approved role/name pair, never a
      // snapshot, credential, DOM text, old NodeTarget or prior pass result.
      if (resolved && outcome !== 'hit')
        await client.query(
          `INSERT INTO regression_locator_hints(
             project_id,cache_key,source_version_id,hint
           ) VALUES($1,$2,$3,$4)
           ON CONFLICT(project_id,cache_key) DO UPDATE SET
             hint=EXCLUDED.hint,updated_at=clock_timestamp(),
             expires_at=clock_timestamp()+interval '7 days'`,
          [
            scope.projectId,
            item.key,
            item.sourceVersionId,
            { fingerprint: item.fingerprint },
          ],
        );
    });
  }
  async work(scope: WorkerScope, proof: LeaseProof): Promise<Work> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.workIn(scope, proof);
      } catch (error) {
        if (error !== PREFETCH_RETRY) throw error;
      }
    }
    // Every event of the run makes an unlocked snapshot stale, and a run with
    // several active tasks emits them faster than this reads. Read the last
    // time under the run lock, which no event can overtake: giving up here
    // would stop the task before it did anything.
    return this.workIn(scope, proof, true);
  }
  private async workIn(
    scope: WorkerScope,
    proof: LeaseProof,
    lockFirst = false,
  ): Promise<Work> {
    return this.tx(async (client) => {
      if (lockFirst) await this.validateLease(client, scope, proof);
      const prefetch = await this.prefetchLeaseRun(client, scope, proof);
      if (prefetch.run.contextVersion !== proof.contextVersion)
        throw new StorageError('LEASE_EXPIRED');
      const prefetchedStage = String(
        prefetch.result?.['stage'] ?? prefetch.document.summary,
      );
      const prefetchedSession = ['coordinator', 'finalizer'].includes(
        prefetch.role,
      )
        ? await this.sessions.context(client, prefetch.run)
        : null;
      const prefetchedSessionObjective =
        prefetch.run.executionMode === 'smoke' &&
        prefetch.role === 'explorer' &&
        prefetchedStage === 'explore'
          ? await this.sessions.explorerObjective(client, prefetch.run)
          : null;
      const { job, run } = await this.validateLease(
        client,
        scope,
        proof,
        false,
        false,
        'update',
        prefetch,
      );
      const stage = (job.result?.['stage'] ?? job.document.summary) as Stage;
      const definition = job.case_id
        ? parseContract(
            'CaseDefinition',
            (
              await client.query(
                'SELECT document FROM run_cases WHERE id=$1 AND project_id=$2',
                [job.case_id, scope.projectId],
              )
            ).rows[0].document,
          )
        : null;
      let authStateId: string | null = null;
      /** Mo-style session agent that signs in inside its own browser. */
      let signIn = false;
      /** This login publishes the run's shared_state for later child tasks. */
      let captureSharedState = false;
      /** Session explorer or signed-out case of a login-bound run. */
      let withoutSignIn = false;
      if (
        (run.executionMode === 'smoke' || run.executionMode === 'regression') &&
        ['explore', 'execute', 'reproduce'].includes(stage) &&
        run.effectiveConfig.authProfileVersion !== null
      ) {
        const sessionManaged =
          run.executionMode === 'smoke' &&
          (await this.sessions.read(client, run)) !== null;
        if (sessionManaged && definition?.requiresLogin === false) {
          withoutSignIn = true;
        } else if (sessionManaged) {
          // Unavailable credentials are blocked by the task's sign-in, not
          // work() or the whole run. Read the current mode, never import state.
          const self = (await signInKind(this, client, job, run)) === 'self';
          let profile: AuthProfile | null = null;
          try {
            profile = await readRunAuthProfile(client, run, true, proof);
          } catch (error) {
            if (
              !(error instanceof StorageError) ||
              !['AUTH_FAILED', 'TARGET_NOT_ALLOWED'].includes(error.code)
            )
              throw error;
          }
          const needsSignIn = profile?.mode !== 'none';
          if (needsSignIn) {
            if (
              self &&
              profile?.sharingPolicy === 'shared_state' &&
              profile.version === run.effectiveConfig.authProfileVersion
            ) {
              const authState = (
                await client.query<{
                  scope_status: string;
                  current_state_id: string | null;
                  scope_context_version: number;
                  scope_profile_id: string;
                  scope_profile_version: number;
                  scope_auth_epoch: number;
                  state_id: string | null;
                  state_status: string | null;
                  state_profile_id: string | null;
                  state_profile_version: number | null;
                  state_context_version: number | null;
                  state_auth_epoch: number | null;
                  origin_fingerprint: string | null;
                  creator_status: string | null;
                  creator_end_reason: string | null;
                  session_id: string | null;
                  creator_summary: string | null;
                  creator_role: string | null;
                  creator_job_id: string | null;
                  capture_fencing_token: string | null;
                  creator_result: Record<string, unknown> | null;
                  capture_status: string | null;
                  capture_gate_session_id: string | null;
                  capture_gate_epoch: number | null;
                  capture_gate_result: string | null;
                }>(
                  `SELECT s.status AS scope_status,s.current_state_id,
                          s.context_version AS scope_context_version,
                          s.auth_profile_id AS scope_profile_id,
                          s.auth_profile_version AS scope_profile_version,
                          s.auth_epoch AS scope_auth_epoch,
                          a.id AS state_id,a.status AS state_status,
                          a.auth_profile_id AS state_profile_id,
                          a.auth_profile_version AS state_profile_version,
                          a.context_version AS state_context_version,
                          a.auth_epoch AS state_auth_epoch,
                          a.origin_fingerprint,
                          cs.status AS creator_status,
                          cs.end_reason AS creator_end_reason,
                          cs.id AS session_id,
                          cj.document->>'summary' AS creator_summary,
                          cj.role AS creator_role,
                          cj.id AS creator_job_id,
                          a.capturing_fencing_token AS capture_fencing_token,
                          cj.result AS creator_result,
                          cg.status AS capture_status,
                          g.auth_session_id AS capture_gate_session_id,
                          g.auth_epoch AS capture_gate_epoch,
                          g.result AS capture_gate_result
                   FROM run_auth_scopes s
                   LEFT JOIN run_auth_states a
                     ON a.project_id=s.project_id AND a.run_id=s.run_id
                    AND a.id=s.current_state_id
                   LEFT JOIN auth_execution_sessions cs ON cs.id=a.capturing_session_id
                   LEFT JOIN jobs cj ON cj.project_id=a.project_id AND cj.run_id=a.run_id
                     AND cj.id=a.capturing_task_id
                   LEFT JOIN auth_capture_grants cg ON cg.id=a.capturing_grant_id
                   LEFT JOIN auth_success_gates g ON g.id=cg.success_gate_id
                   WHERE s.project_id=$1 AND s.run_id=$2`,
                  [scope.projectId, run.id],
                )
              ).rows[0];
              const expectedOriginFingerprint = hashPayload(
                profile.allowedOrigins
                  .map((origin) => new URL(origin).origin)
                  .sort(),
              );
              const hasFrozenTuple =
                profile.id === authState?.scope_profile_id &&
                profile.version === run.effectiveConfig.authProfileVersion &&
                profile.version === authState?.scope_profile_version &&
                authState?.scope_context_version === proof.contextVersion &&
                authState?.scope_context_version === run.contextVersion;
              const sharedCreatorMarker =
                authState?.creator_result?.['sharedAuthCaptureLeader'];
              const signedInCreator =
                authState?.creator_status === 'ended' &&
                authState.creator_end_reason === 'signed_in' &&
                ((authState.creator_summary === 'explore' &&
                  authState.creator_role === 'explorer') ||
                  (authState.creator_summary === 'execute' &&
                    authState.creator_role === 'executor') ||
                  (authState.creator_summary === 'reproduce' &&
                    authState.creator_role === 'reproducer')) &&
                sharedCreatorMarker !== null &&
                typeof sharedCreatorMarker === 'object' &&
                (sharedCreatorMarker as Record<string, unknown>)[
                  'profileId'
                ] === profile.id &&
                (sharedCreatorMarker as Record<string, unknown>)[
                  'profileVersion'
                ] === profile.version &&
                (sharedCreatorMarker as Record<string, unknown>)[
                  'contextVersion'
                ] === proof.contextVersion &&
                (sharedCreatorMarker as Record<string, unknown>)[
                  'authEpoch'
                ] === authState.scope_auth_epoch &&
                (sharedCreatorMarker as Record<string, unknown>)['taskId'] ===
                  authState.creator_job_id &&
                // The marker names the fence that captured this state; the
                // creator task may since have been re-leased (a later fence).
                Number(
                  (sharedCreatorMarker as Record<string, unknown>)[
                    'fencingToken'
                  ],
                ) === Number(authState.capture_fencing_token);
              const authJobCreator =
                authState?.creator_summary === 'auth' &&
                ['active', 'ended'].includes(
                  String(authState.creator_status),
                ) &&
                (authState.creator_status !== 'ended' ||
                  ['auth_finished', 'interrupted'].includes(
                    authState.creator_end_reason ?? '',
                  ));
              const validState =
                hasFrozenTuple &&
                authState?.scope_status === 'granted' &&
                authState.current_state_id &&
                authState.state_id === authState.current_state_id &&
                authState.state_status === 'granted' &&
                authState.state_profile_id === profile.id &&
                authState.state_profile_version === profile.version &&
                authState.state_context_version === proof.contextVersion &&
                authState.state_auth_epoch === authState.scope_auth_epoch &&
                authState.origin_fingerprint === expectedOriginFingerprint &&
                authState.capture_status === 'consumed' &&
                authState.capture_gate_session_id === authState.session_id &&
                authState.capture_gate_epoch === authState.scope_auth_epoch &&
                authState.capture_gate_result === 'passed' &&
                (signedInCreator || authJobCreator);
              // Fail safe: a task whose imported state was already rejected
              // once signs in by itself instead of importing again.
              const priorRetries = job.result?.['sharedAuthStateRetryCount'];
              const importRetried =
                typeof priorRetries === 'number' && priorRetries >= 1;
              if (validState && !importRetried) {
                authStateId = authState!.current_state_id;
              } else if (validState) {
                signIn = true;
              } else {
                const staleEpoch =
                  hasFrozenTuple && authState?.current_state_id
                    ? await this.authStateService.invalidateStaleSharedStateForWork(
                        client,
                        scope,
                        proof,
                        authState.current_state_id,
                      )
                    : null;
                const epoch = staleEpoch ?? authState?.scope_auth_epoch ?? 1;
                const profileVersion = profile.version;
                // Fail safe and bounded: after the first state and one
                // recapture were both rejected, or a leader signed in but
                // could not publish this epoch, children sign in by
                // themselves (as before shared reuse) instead of electing
                // another leader or waiting for one.
                const sharing = (
                  await client.query<{
                    revoked: number;
                    capture_failed: boolean;
                  }>(
                    `SELECT (SELECT count(*)::int FROM run_auth_states
                             WHERE project_id=$1 AND run_id=$2 AND status='revoked'
                               AND auth_profile_id=$3 AND auth_profile_version=$4
                               AND context_version=$5) AS revoked,
                            EXISTS (SELECT 1 FROM auth_execution_sessions s
                             JOIN jobs j ON j.project_id=s.project_id
                               AND j.run_id=s.run_id AND j.id=s.task_id
                             WHERE s.project_id=$1 AND s.run_id=$2
                               AND s.purpose='initializer' AND s.status='ended'
                               AND s.end_reason='signed_in'
                               AND s.auth_profile_id=$3 AND s.auth_profile_version=$4
                               AND s.context_version=$5 AND s.auth_epoch=$6
                               AND j.result->'sharedAuthCaptureLeader'->>'authEpoch'=s.auth_epoch::text
                               AND j.result->'sharedAuthCaptureLeader'->>'fencingToken'=s.fencing_token::text
                               AND NOT EXISTS (SELECT 1 FROM run_auth_states a
                                 WHERE a.project_id=s.project_id AND a.run_id=s.run_id
                                   AND a.capturing_session_id=s.id)
                            ) AS capture_failed`,
                    [
                      scope.projectId,
                      run.id,
                      profile.id,
                      profileVersion,
                      proof.contextVersion,
                      epoch,
                    ],
                  )
                ).rows[0];
                const sharingStopped =
                  Number(sharing?.revoked ?? 0) >= 2 ||
                  sharing?.capture_failed === true;
                const leaderMarker = {
                  profileId: profile.id,
                  profileVersion,
                  contextVersion: proof.contextVersion,
                  authEpoch: epoch,
                  taskId: job.id,
                  fencingToken: proof.fencingToken,
                };
                const activeMarker = sharingStopped
                  ? 0
                  : (
                      await client.query(
                        `SELECT 1 FROM jobs j
                     JOIN task_leases l ON l.project_id=j.project_id
                       AND l.task_id=j.id AND l.fencing_token=j.fencing_token
                     WHERE j.project_id=$1 AND j.run_id=$2 AND j.id<>$3
                       AND j.status='running' AND j.lease_until>clock_timestamp()
                       AND l.lease_until>clock_timestamp() AND l.released_at IS NULL
                       AND j.result->'sharedAuthCaptureLeader'->>'profileId'=$4
                       AND j.result->'sharedAuthCaptureLeader'->>'profileVersion'=$5::text
                       AND j.result->'sharedAuthCaptureLeader'->>'contextVersion'=$6::text
                       AND j.result->'sharedAuthCaptureLeader'->>'authEpoch'=$7::text
                     LIMIT 1`,
                        [
                          scope.projectId,
                          run.id,
                          job.id,
                          profile.id,
                          profileVersion,
                          proof.contextVersion,
                          epoch,
                        ],
                      )
                    ).rowCount;
                if (activeMarker) {
                  const waitCount =
                    typeof job.result?.['sharedAuthStateWaitCount'] ===
                      'number' &&
                    Number.isSafeInteger(job.result['sharedAuthStateWaitCount'])
                      ? job.result['sharedAuthStateWaitCount']
                      : 0;
                  if (waitCount >= 40)
                    return {
                      run,
                      task: { ...job.document, status: job.status },
                      stage,
                      targetUrl: run.targetUrl,
                      tlsPolicy: 'strict',
                      contextId: '',
                      authStateId: null,
                      attemptId: null,
                      definition,
                      findingId: null,
                      finding: null,
                      authStateWaitExpired: true,
                    };
                  await this.releaseSlots(client, scope.projectId, job.id);
                  await client.query(
                    'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2 AND released_at IS NULL',
                    [job.id, proof.fencingToken],
                  );
                  await client.query(
                    `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
                       available_at=clock_timestamp()+15*interval '1 second',
                       result=COALESCE(result,'{}'::jsonb)||$3::jsonb
                     WHERE project_id=$1 AND id=$2`,
                    [
                      scope.projectId,
                      job.id,
                      JSON.stringify({
                        sharedAuthStateWaitCount: waitCount + 1,
                      }),
                    ],
                  );
                  await this.pulse(client, scope.projectId, run.id);
                  await appendEvent(
                    client,
                    scope.projectId,
                    run.id,
                    'task.updated',
                    { ...job.document, status: 'queued' },
                  );
                  return {
                    run,
                    task: { ...job.document, status: 'queued' },
                    stage,
                    targetUrl: run.targetUrl,
                    tlsPolicy: 'strict',
                    contextId: '',
                    authStateId: null,
                    attemptId: null,
                    definition,
                    findingId: null,
                    finding: null,
                    deferredAuthState: true,
                  };
                }
                if (sharingStopped) {
                  signIn = true;
                } else {
                  await client.query(
                    `UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||$3::jsonb
                     WHERE project_id=$1 AND id=$2`,
                    [
                      scope.projectId,
                      job.id,
                      JSON.stringify({ sharedAuthCaptureLeader: leaderMarker }),
                    ],
                  );
                  job.result = {
                    ...(job.result ?? {}),
                    sharedAuthCaptureLeader: leaderMarker,
                  };
                  signIn = true;
                  captureSharedState = true;
                }
              }
            } else if (self) signIn = true;
            else withoutSignIn = true;
          }
        } else {
          const profile = await readRunAuthProfile(client, run);
          if (!profile) throw new StorageError('AUTH_FAILED');
          if (profile.mode !== 'none') {
            const authority = (
              await client.query<{
                status: string;
                current_state_id: string | null;
                context_version: number;
                auth_profile_id: string;
                auth_profile_version: number;
              }>(
                `SELECT status,current_state_id,context_version,
                        auth_profile_id,auth_profile_version
                 FROM run_auth_scopes WHERE project_id=$1 AND run_id=$2`,
                [scope.projectId, run.id],
              )
            ).rows[0];
            if (
              !authority ||
              authority.status !== 'granted' ||
              !authority.current_state_id ||
              authority.context_version !== proof.contextVersion ||
              authority.auth_profile_id !== profile.id ||
              authority.auth_profile_version !== profile.version
            )
              throw new StorageError('AUTH_FAILED');
            authStateId = authority.current_state_id;
          }
        }
      }
      let targetUrl = run.targetUrl;
      const raw = (
        await client.query(
          'SELECT v.*,s.purpose FROM runs r JOIN secret_versions v ON v.project_id=r.project_id AND v.secret_id=r.raw_url_secret_id AND v.version=r.raw_url_secret_version JOIN secrets s ON s.id=v.secret_id AND s.project_id=v.project_id WHERE r.id=$1 AND r.project_id=$2 AND NOT s.revoked',
          [run.id, scope.projectId],
        )
      ).rows[0];
      if (raw)
        targetUrl = this.vault.decrypt(
          {
            ciphertext: raw.ciphertext,
            nonce: raw.nonce,
            authTag: raw.auth_tag,
            keyVersion: raw.key_version,
          },
          {
            projectId: scope.projectId,
            secretId: raw.secret_id,
            purpose: raw.purpose,
          },
        );
      if (
        typeof job.result?.['entryUrl'] === 'string' &&
        displayUrl(job.result['entryUrl']) !== run.targetUrl
      )
        targetUrl = job.result['entryUrl'];

      if (run.executionMode === 'regression') {
        if (definition) {
          const snapshot = (
            await client.query(
              'SELECT binding FROM run_case_regression_bindings WHERE project_id=$1 AND run_id=$2 AND case_id=$3',
              [scope.projectId, run.id, definition.id],
            )
          ).rows[0];
          if (
            !snapshot ||
            !definition.regression ||
            hashPayload(snapshot.binding) !== hashPayload(definition.regression)
          )
            throw new StorageError('VALIDATION_ERROR');
        } else if (
          ['execute', 'reproduce'].includes(
            String(job.result?.['stage'] ?? job.document.summary),
          )
        )
          throw new StorageError('VALIDATION_ERROR');
      }
      let contextId: string = randomUUID(),
        attemptId: string | null = null;
      // A signed-in browser context is frozen on the task: importer and
      // self sign-in sessions bind to it and never invent another one.
      const boundContext = authStateId !== null || signIn;
      if (boundContext && typeof job.result?.['authContextId'] === 'string') {
        const frozenContext = job.result['authContextId'];
        if (
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(frozenContext)
        )
          throw new StorageError('VALIDATION_ERROR');
        contextId = frozenContext;
      }
      if (definition) {
        await client.query('SELECT id FROM run_cases WHERE id=$1 FOR UPDATE', [
          definition.id,
        ]);
        const existing = (
          await client.query(
            "SELECT id,context_id FROM case_attempts WHERE project_id=$1 AND run_id=$2 AND case_id=$3 AND task_id=$4 AND status='running' ORDER BY attempt_number DESC LIMIT 1",
            [scope.projectId, run.id, job.case_id, job.id],
          )
        ).rows[0];
        if (existing) {
          attemptId = existing.id;
          if (
            boundContext &&
            job.result?.['authContextId'] &&
            job.result['authContextId'] !== existing.context_id
          )
            throw new StorageError('VERSION_CONFLICT');
          contextId = existing.context_id;
        } else {
          if (job.role === 'reproducer') {
            const scheduled = (
              await client.query(
                "SELECT * FROM budget_reservations WHERE project_id=$1 AND task_id=$2 AND kind='reproduction' AND status='reserved' AND fencing_token IS NULL FOR UPDATE",
                [scope.projectId, job.id],
              )
            ).rows[0];
            let reservationId: string;
            if (scheduled) {
              await client.query(
                'UPDATE budget_reservations SET fencing_token=$2 WHERE id=$1',
                [scheduled.id, proof.fencingToken],
              );
              reservationId = scheduled.id;
            } else
              reservationId = (
                await this.reserve(client, scope, proof, 'reproduction', {
                  reproductions: 1,
                })
              ).id;
            await this.settleIn(
              client,
              scope,
              proof,
              reservationId,
              { reproductions: 1 },
              'reported',
            );
          }
          attemptId = randomUUID();
          await client.query(
            "INSERT INTO case_attempts(id,project_id,run_id,case_id,task_id,attempt_number,status,context_id,started_at) VALUES($1,$2,$3,$4,$5,(SELECT COALESCE(max(attempt_number),0)+1 FROM case_attempts WHERE case_id=$4),'running',$6,clock_timestamp())",
            [
              attemptId,
              scope.projectId,
              run.id,
              definition.id,
              job.id,
              contextId,
            ],
          );
        }
      }
      if (boundContext) {
        // Persist the actual case-attempt/Work context before private
        // importer allocation; it must never invent another browser context.
        await client.query(
          `UPDATE jobs SET result=jsonb_set(
             COALESCE(result, '{}'::jsonb), '{authContextId}',
             to_jsonb($3::text), true)
           WHERE id=$1 AND project_id=$2`,
          [job.id, scope.projectId, contextId],
        );
      }
      let tlsPolicy: 'strict' | 'allow_self_signed' = 'strict';
      if (run.effectiveConfig.environmentVersion !== null) {
        const frozenEnvironment = (
          await client.query<{ document: unknown }>(
            `SELECT v.document FROM runs r
             JOIN environment_versions v
               ON v.project_id=r.project_id
                 AND v.environment_id=r.environment_id
                 AND v.version=r.environment_version
             WHERE r.project_id=$1 AND r.id=$2`,
            [scope.projectId, run.id],
          )
        ).rows[0];
        if (!frozenEnvironment) throw new StorageError('NOT_FOUND');
        const environment = parseContract(
          'Environment',
          frozenEnvironment.document,
        );
        if (environment.tlsPolicy === 'allow_self_signed') {
          const origin = new URL(targetUrl).origin;
          // IgnoreHTTPSErrors is context-wide. Never weaken trust for another
          // origin, including an IdP or a redirect, or for mutable env settings.
          if (
            environment.allowedOrigins.length !== 1 ||
            environment.allowedOrigins[0] !== origin ||
            run.effectiveConfig.allowedOrigins.length !== 1 ||
            run.effectiveConfig.allowedOrigins[0] !== origin
          )
            throw new StorageError('TARGET_NOT_ALLOWED');
          tlsPolicy = 'allow_self_signed';
        }
      }
      const session = ['coordinator', 'finalizer'].includes(job.role)
        ? prefetchedSession
        : null;
      const currentStage = String(
        job.result?.['stage'] ?? job.document.summary,
      );
      const sessionObjective =
        run.executionMode === 'smoke' &&
        job.role === 'explorer' &&
        currentStage === 'explore'
          ? prefetchedSessionObjective
          : null;
      return {
        run,
        ...(session ? { session } : {}),
        ...(sessionObjective ? { sessionObjective } : {}),
        task: { ...job.document, status: job.status },
        stage,
        targetUrl,
        tlsPolicy,
        contextId,
        authStateId,
        ...(typeof job.result?.['authExpiryReadRetryCount'] === 'number' &&
        job.result['authExpiryReadRetryCount'] > 0 &&
        job.result['authExpiryReadFailure'] &&
        typeof job.result['authExpiryReadFailure'] === 'object'
          ? {
              authExpiryReadRecovery: {
                count: job.result['authExpiryReadRetryCount'],
                failure: job.result['authExpiryReadFailure'] as {
                  method: 'GET' | 'HEAD' | 'POST';
                  path: string;
                  status: 401 | 403;
                },
              },
            }
          : {}),
        attemptId,
        definition,
        ...(definition?.regression
          ? {
              regressionPlan: createRegressionPlan(definition.regression, {
                projectId: scope.projectId,
                allowedOrigins: run.effectiveConfig.allowedOrigins,
                env: await this.regressionEnvironment(client, run),
                maxExpandedSteps: run.effectiveConfig.budget.maxActionsPerCase,
              }),
            }
          : {}),
        findingId:
          typeof job.result?.['findingId'] === 'string'
            ? job.result['findingId']
            : null,
        finding:
          typeof job.result?.['findingId'] === 'string'
            ? ((
                await client.query<{ document: unknown }>(
                  'SELECT document FROM findings WHERE project_id=$1 AND run_id=$2 AND id=$3',
                  [scope.projectId, run.id, job.result['findingId']],
                )
              ).rows.map((row) => parseContract('Finding', row.document))[0] ??
              null)
            : null,
        ...(signIn ? { signIn } : {}),
        ...(captureSharedState ? { captureSharedState: true } : {}),
        ...(withoutSignIn ? { withoutSignIn } : {}),
      };
    });
  }
  private async assertExternalWorkOpen(
    client: PoolClient,
    job: JobRow,
    run: Run,
  ) {
    // Check under the run lock even if tick had to defer its atomic stop.
    // Keep this at authorization boundaries, not in private OTP polling or
    // result settlement. A local recovery may only finish its verdict.
    if (
      isLocalRecovery(job) ||
      (!isRunStopping(run.terminationReason) &&
        (await hasExpiredPendingInput(client, run.projectId, run.id)))
    )
      throw new StorageError('LEASE_EXPIRED');
  }
  async availableRunActions(
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<number> {
    return this.tx(async (client) => {
      // Advisory snapshot only. Each grant still reserves against the live ledger.
      const { run } = await this.validateLease(
        client,
        scope,
        proof,
        false,
        false,
        'share',
      );
      const budget = (
        await client.query<{
          limits: BudgetLimits;
          used: BudgetUsed;
          reserved: Counters;
        }>(
          'SELECT limits,used,reserved FROM run_budgets WHERE project_id=$1 AND run_id=$2',
          [scope.projectId, run.id],
        )
      ).rows[0];
      if (!budget) return 0;
      return Math.max(
        0,
        budget.limits.maxActions -
          budget.used.actions -
          (budget.reserved.actions ?? 0),
      );
    });
  }
  async reserve(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    kind: 'model' | 'action' | 'reproduction',
    amount: Counters,
    requestId = randomUUID(),
  ): Promise<Reservation> {
    const { job, run } = await this.validateLease(client, scope, proof);
    await this.assertExternalWorkOpen(client, job, run);
    const previous = (
      await client.query(
        'SELECT * FROM budget_reservations WHERE project_id=$1 AND request_id=$2',
        [scope.projectId, requestId],
      )
    ).rows[0];
    if (previous) {
      if (
        previous.task_id !== job.id ||
        previous.fencing_token !== String(proof.fencingToken) ||
        hashPayload(previous.reserved) !== hashPayload(amount)
      )
        throw new StorageError('IDEMPOTENCY_CONFLICT');
      return { id: previous.id, requestId, amount };
    }
    const budget = (
      await client.query<{
        limits: BudgetLimits;
        used: BudgetUsed;
        reserved: Counters;
      }>(
        'SELECT * FROM run_budgets WHERE run_id=$1 AND project_id=$2 FOR UPDATE',
        [run.id, scope.projectId],
      )
    ).rows[0]!;
    const next = reserve(budget.limits, budget.used, budget.reserved, amount);
    await client.query('UPDATE run_budgets SET reserved=$2 WHERE run_id=$1', [
      run.id,
      next,
    ]);
    const id = randomUUID();
    await client.query(
      "INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'reserved')",
      [
        id,
        scope.projectId,
        run.id,
        job.id,
        requestId,
        proof.fencingToken,
        kind,
        amount,
      ],
    );
    return { id, requestId, amount };
  }
  async settle(
    scope: WorkerScope,
    proof: LeaseProof,
    reservationId: string,
    charged: Counters,
    source: 'reported' | 'estimated' | 'unknown' | 'released',
  ): Promise<void> {
    await this.tx((client) =>
      this.settleIn(client, scope, proof, reservationId, charged, source),
    );
  }
  async settleIn(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    id: string,
    amount: Counters,
    source: string,
  ): Promise<void> {
    const boundJob = (
      await client.query(
        'SELECT id,run_id FROM jobs WHERE id=$1 AND project_id=$2 FOR UPDATE',
        [proof.taskId, scope.projectId],
      )
    ).rows[0];
    if (!boundJob) throw new StorageError('LEASE_EXPIRED');
    await client.query(
      'SELECT id FROM runs WHERE id=$1 AND project_id=$2 FOR UPDATE',
      [boundJob.run_id, scope.projectId],
    );
    const r = (
      await client.query(
        'SELECT br.* FROM budget_reservations br JOIN task_leases l ON l.project_id=br.project_id AND l.task_id=br.task_id AND l.fencing_token=br.fencing_token WHERE br.project_id=$1 AND br.id=$2 AND br.task_id=$3 AND br.fencing_token=$4 AND l.worker_id=$5 AND l.token_hash=$6 FOR UPDATE OF br',
        [
          scope.projectId,
          id,
          proof.taskId,
          proof.fencingToken,
          scope.workerId,
          hashToken(proof.leaseToken),
        ],
      )
    ).rows[0];
    if (!r) throw new StorageError('LEASE_EXPIRED');
    if (r.status !== 'reserved') {
      if (r.status === 'unknown') return;
      if (hashPayload(r.charged ?? {}) !== hashPayload(amount))
        throw new StorageError('IDEMPOTENCY_CONFLICT');
      return;
    }
    const budget = (
      await client.query<{
        used: BudgetUsed;
        reserved: Counters;
        limits: BudgetLimits;
      }>(
        'SELECT * FROM run_budgets WHERE project_id=$1 AND run_id=$2 FOR UPDATE',
        [scope.projectId, r.run_id],
      )
    ).rows[0]!;
    const charged = source === 'unknown' ? r.reserved : amount;
    for (const [k, v] of Object.entries(charged)) {
      if (
        ![
          'activeSeconds',
          'actions',
          'modelCalls',
          'reproductions',
          'totalTokens',
        ].includes(k) ||
        !Number.isSafeInteger(v) ||
        Number(v) < 0
      )
        throw new StorageError('VALIDATION_ERROR');
      budget.used[k as keyof BudgetUsed] += Number(v);
    }
    for (const [key, value] of Object.entries(r.reserved as Counters)) {
      const k = key as keyof BudgetUsed;
      budget.reserved[k] = Math.max(
        0,
        (budget.reserved[k] ?? 0) - (value ?? 0),
      );
    }
    await client.query(
      'UPDATE run_budgets SET used=$2,reserved=$3 WHERE run_id=$1',
      [r.run_id, budget.used, budget.reserved],
    );
    await client.query(
      'UPDATE budget_reservations SET status=$2,charged=$3 WHERE id=$1',
      [
        id,
        source === 'unknown'
          ? 'unknown'
          : source === 'released'
            ? 'released'
            : 'settled',
        charged,
      ],
    );
    if (source === 'unknown')
      await client.query(
        'UPDATE model_requests SET status=\'unknown\',redacted_diagnostic=redacted_diagnostic||\'{"usageSource":"unknown"}\'::jsonb WHERE reservation_id=$1 AND project_id=$2',
        [id, scope.projectId],
      );
    await appendEvent(client, scope.projectId, r.run_id, 'budget.updated', {
      used: budget.used,
      limits: budget.limits,
    });
  }
  async grantAction(
    scope: WorkerScope,
    proof: LeaseProof,
    input: unknown,
    regressionSource?: import('@localqa/contracts').RegressionStepSource,
    decisionNote?: unknown,
  ): Promise<ActionGrant> {
    return this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof);
      const sessionManaged =
        run.executionMode === 'smoke' &&
        (await this.sessions.read(client, run)) !== null;
      const signedOutCase =
        sessionManaged &&
        ((job.role === 'explorer' &&
          !job.case_id &&
          job.result?.['signedOut'] === true) ||
          (job.case_id
            ? (
                await client.query<{ document: { requiresLogin?: boolean } }>(
                  'SELECT document FROM run_cases WHERE id=$1 AND project_id=$2 AND run_id=$3',
                  [job.case_id, scope.projectId, run.id],
                )
              ).rows[0]?.document.requiresLogin === false
            : false));
      if (
        run.effectiveConfig.authProfileVersion !== null &&
        !signedOutCase &&
        ['explore', 'execute', 'reproduce'].includes(
          String(job.result?.['stage'] ?? job.document.summary),
        )
      ) {
        // Check the task-pinned version for self sign-in, and the frozen run
        // version for imported auth. Revocation is serialized against grants.
        const selfSignIn =
          (await signInKind(this, client, job, run)) === 'self';
        const bound = (
          await client.query<{
            revoked: boolean;
            document: unknown;
            current_status: string | null;
            scope_status: string | null;
            current_state_id: string | null;
            scope_context_version: number | null;
            scope_auth_epoch: number | null;
            scope_profile_version: number | null;
          }>(
            `SELECT p.revoked,v.document,h.document->>'status' AS current_status,
               s.status AS scope_status,
               s.current_state_id,s.context_version AS scope_context_version,
               s.auth_epoch AS scope_auth_epoch,
               s.auth_profile_version AS scope_profile_version
             FROM runs r
             JOIN auth_profiles p ON p.project_id=r.project_id AND p.id=r.auth_profile_id
               AND p.deleted_at IS NULL
             JOIN auth_profile_versions h ON h.project_id=p.project_id
               AND h.auth_profile_id=p.id AND h.version=p.version
             JOIN auth_profile_versions v ON v.project_id=p.project_id
               AND v.auth_profile_id=p.id
               AND v.version=CASE WHEN $3::boolean THEN COALESCE((
                 SELECT a.auth_profile_version FROM auth_execution_sessions a
                 WHERE a.project_id=r.project_id AND a.run_id=r.id AND a.task_id=$4::uuid
                   AND a.fencing_token=$5 AND a.context_version=$6 AND a.purpose='initializer'
               ),p.version) ELSE r.auth_profile_version END
             LEFT JOIN run_auth_scopes s ON s.project_id=r.project_id AND s.run_id=r.id
             WHERE r.project_id=$1 AND r.id=$2 FOR SHARE OF p`,
            [
              scope.projectId,
              run.id,
              selfSignIn,
              job.id,
              proof.fencingToken,
              proof.contextVersion,
            ],
          )
        ).rows[0];
        if (
          !bound ||
          bound.revoked ||
          (selfSignIn && bound.current_status !== 'active')
        )
          throw new StorageError('AUTH_FAILED');
        const profile = parseContract('AuthProfile', bound.document);

        if (sessionManaged && profile.mode !== 'none') {
          if (profile.status !== 'active')
            throw new StorageError('AUTH_FAILED');
          // A session agent acts only after its own server-verified sign-in
          // in this lease; an explorer of the run looks around signed out.
          if (selfSignIn) {
            if (
              !bound.scope_status ||
              bound.scope_status === 'revoked' ||
              bound.scope_context_version !== proof.contextVersion
            )
              throw new StorageError('AUTH_FAILED');
            // A task-local sign-in stays valid when another child rejects the
            // run's shared state (that advances the shared-state epoch only).
            const signedIn = await client.query(
              `SELECT 1 FROM auth_success_gates g
               JOIN auth_execution_sessions s ON s.id=g.auth_session_id
               WHERE s.project_id=$1 AND s.task_id=$2 AND s.fencing_token=$3
                 AND s.context_version=$4 AND s.purpose='initializer'
                 AND s.context_id=$5::uuid AND s.auth_profile_id=$6::uuid
                 AND s.auth_profile_version=$7
                 AND s.end_reason='signed_in' AND s.status='ended'
                 AND g.result='passed' LIMIT 1`,
              [
                scope.projectId,
                job.id,
                proof.fencingToken,
                proof.contextVersion,
                job.result?.['authContextId'],
                profile.id,
                profile.version,
              ],
            );
            // A shared_state child acts under its completed, successful
            // import of the run's current state in this lease instead.
            const imported =
              signedIn.rowCount ||
              bound.scope_status !== 'granted' ||
              !bound.current_state_id ||
              bound.scope_profile_version !==
                run.effectiveConfig.authProfileVersion
                ? null
                : await client.query(
                    `SELECT 1 FROM auth_execution_sessions s
                     JOIN auth_import_grants g ON g.auth_session_id=s.id
                       AND g.project_id=s.project_id AND g.task_id=s.task_id
                     WHERE s.project_id=$1 AND s.run_id=$2 AND s.task_id=$3
                       AND s.fencing_token=$4 AND s.context_version=$5
                       AND s.purpose='importer' AND s.status='active'
                       AND s.expires_at>clock_timestamp()
                       AND s.context_id=$6::uuid AND s.auth_profile_id=$7::uuid
                       AND s.auth_profile_version=$8 AND s.auth_epoch=$9
                       AND s.import_auth_state_id=$10::uuid
                       AND g.auth_state_id=$10::uuid AND g.status='completed'
                       AND g.result_hash=$11 LIMIT 1`,
                    [
                      scope.projectId,
                      run.id,
                      job.id,
                      proof.fencingToken,
                      proof.contextVersion,
                      job.result?.['authContextId'],
                      profile.id,
                      run.effectiveConfig.authProfileVersion,
                      bound.scope_auth_epoch,
                      bound.current_state_id,
                      hashPayload({ status: 'succeeded' }),
                    ],
                  );
            if (!signedIn.rowCount && !imported?.rowCount)
              throw new StorageError('AUTH_FAILED');
          }
        } else if (
          profile.status !== 'active' ||
          profile.version !== run.effectiveConfig.authProfileVersion ||
          (profile.mode !== 'none' &&
            (bound.scope_status !== 'granted' ||
              !bound.current_state_id ||
              bound.scope_context_version !== proof.contextVersion ||
              bound.scope_profile_version !== profile.version))
        )
          throw new StorageError('AUTH_FAILED');
      }
      const requested = parseContract('ToolCall', input);
      const sessionInteractions =
        (await this.sessions.read(client, run)) !== null;
      const call =
        run.executionMode === 'regression' &&
        ['executor', 'reproducer'].includes(job.role) &&
        ['click', 'type_text'].includes(requested.name)
          ? requested
          : validateBrowserTool(
              job.role,
              input,
              run.effectiveConfig.allowedOrigins,
              this.protectedOrigins,
              sessionInteractions,
            );
      let writeTarget: ReturnType<typeof classifyBusinessWriteTarget> = null;
      let writeSnapshot: BrowserSnapshot | undefined;
      if (sessionInteractions && 'target' in call.args && call.args.target) {
        const target = call.args.target;
        const owned = (
          await client.query<{ document: BrowserSnapshot }>(
            'SELECT document FROM page_snapshots WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND id=$4',
            [scope.projectId, run.id, job.id, target.snapshotId],
          )
        ).rows[0]?.document;
        const latest = (
          await client.query<{ result_hash: string }>(
            "SELECT i.result_hash FROM action_intents i JOIN steps s ON s.action_id=i.id AND s.project_id=i.project_id AND s.run_id=i.run_id AND s.task_id=i.task_id WHERE i.project_id=$1 AND i.run_id=$2 AND i.task_id=$3 AND i.outcome='succeeded' AND i.tool_call->>'name'<>'capture' ORDER BY s.seq DESC LIMIT 1",
            [scope.projectId, run.id, job.id],
          )
        ).rows[0];
        const decision = evaluateTargetGrant({
          target,
          owned,
          latestResultHash: latest?.result_hash ?? null,
          call,
          signedOutCase,
          actionPolicy: run.effectiveConfig.actionPolicy,
          writeScope: run.effectiveConfig.writeScope ?? [],
        });
        if (decision.denial)
          throw actionDenied(
            decision.denial,
            decision.node,
            decision.enterButton,
            decision.denial === 'TARGET_NOT_FOUND' ? owned?.pageId : undefined,
          );
        if (run.effectiveConfig.actionPolicy === 'approved_workflows') {
          writeTarget = classifyBusinessWriteTarget(call, owned);
          writeSnapshot = owned;
        }
        if (decision.releasedSensitive) {
          const value = inputValueOf(call);
          if (value !== null && value.length > 0) {
            // Decrypt, compare, drop: neither value enters a log, event,
            // result or error, and a failed read fails closed.
            const saved = await readSavedAuthValues(
              client,
              this.vault,
              run,
              proof,
            );
            let matched: boolean;
            try {
              matched = matchesSavedCredential(value, saved);
            } finally {
              saved.length = 0;
            }
            if (matched) {
              console.warn(
                JSON.stringify({
                  event: 'action.denied',
                  reasonCode: 'SAVED_CREDENTIAL_INPUT',
                  runId: run.id,
                  taskId: job.id,
                  tool: call.name,
                }),
              );
              throw actionDenied('SAVED_CREDENTIAL_INPUT', decision.node);
            }
          }
        }
      }
      let verifiedSource:
        import('@localqa/contracts').RegressionStepSource | undefined;
      if (run.executionMode === 'regression') {
        if (!job.case_id || !regressionSource)
          throw new StorageError('VALIDATION_ERROR');
        verifiedSource = parseContract(
          'RegressionStepSource',
          regressionSource,
        );
        const binding = (
          await client.query(
            'SELECT binding FROM run_case_regression_bindings WHERE project_id=$1 AND run_id=$2 AND case_id=$3',
            [scope.projectId, run.id, job.case_id],
          )
        ).rows[0]?.binding;
        if (!binding) throw new StorageError('VALIDATION_ERROR');
        const plan = createRegressionPlan(binding, {
          projectId: scope.projectId,
          allowedOrigins: run.effectiveConfig.allowedOrigins,
          env: await this.regressionEnvironment(client, run),
          maxExpandedSteps: run.effectiveConfig.budget.maxActionsPerCase,
        });
        const entry = plan.steps.find(
          (entry) => hashPayload(entry.source) === hashPayload(verifiedSource),
        );
        if (!entry) throw new StorageError('VALIDATION_ERROR');
        const utility = ['observe', 'capture'].includes(call.name);
        if (!utility && entry.step.kind !== 'ai_action') {
          if (
            call.name !== entry.step.kind ||
            (entry.step.kind === 'navigate' &&
              call.name === 'navigate' &&
              entry.step.url !== call.args.url) ||
            (entry.step.kind === 'type_text' &&
              call.name === 'type_text' &&
              entry.step.text !== call.args.text)
          )
            throw new StorageError('VALIDATION_ERROR');
        }
        if ('target' in call.args) {
          const target = call.args.target;
          const owned = (
            await client.query(
              'SELECT document FROM page_snapshots WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND id=$4',
              [scope.projectId, run.id, job.id, target.snapshotId],
            )
          ).rows[0]?.document;
          if (
            !owned ||
            owned.pageId !== target.pageId ||
            !owned.nodes.some(
              (node: { nodeId: string; frameId: string }) =>
                node.nodeId === target.nodeId &&
                node.frameId === (target.frameId ?? 'main'),
            )
          )
            throw new StorageError('NOT_FOUND');
          const latest = (
            await client.query(
              "SELECT i.result_hash FROM action_intents i JOIN steps s ON s.action_id=i.id AND s.project_id=i.project_id AND s.run_id=i.run_id AND s.task_id=i.task_id WHERE i.project_id=$1 AND i.run_id=$2 AND i.task_id=$3 AND i.outcome='succeeded' AND i.tool_call->>'name'<>'capture' ORDER BY s.seq DESC LIMIT 1",
              [scope.projectId, run.id, job.id],
            )
          ).rows[0];
          if (
            latest?.result_hash !==
            hashPayload({ status: 'succeeded', snapshot: owned, evidence: [] })
          )
            throw new StorageError('VERSION_CONFLICT');
          if (run.effectiveConfig.actionPolicy === 'approved_workflows')
            writeTarget = classifyBusinessWriteTarget(call, owned);
        }
      } else if (regressionSource) throw new StorageError('VALIDATION_ERROR');
      if (job.case_id) {
        const caseActions = (
          await client.query(
            // A task's own sign-in steps are private and bounded on their own;
            // they do not use up the case's action allowance. Evidence
            // captures do not either: they are read-only screenshots, and the
            // report phase needs one after the last test step. A task claimed
            // again starts over in a new browser, so only the actions of this
            // lease count; the run's own limits bound repeated claims.
            "SELECT count(*)::integer n FROM action_intents WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND fencing_token=$5 AND tool_call->>'name' <> 'capture' AND ($4::boolean OR auth_session_id IS NULL)",
            [
              scope.projectId,
              run.id,
              job.id,
              (await signInKind(this, client, job, run)) !== 'self',
              proof.fencingToken,
            ],
          )
        ).rows[0].n;
        // A spent case allowance is the agent's to handle (report from the
        // evidence it has); it must not look like a run-wide budget stop.
        if (
          call.name !== 'capture' &&
          caseActions >= run.effectiveConfig.budget.maxActionsPerCase
        )
          throw actionDenied('CASE_ACTION_LIMIT');
      }
      // Already queued or leased work must recheck before a business write.
      // The lease validation holds the run lock; the check and intent insert
      // serialize competing grants for this case. Siblings and ordinary
      // observations/interactions do not wait on another case's writes.
      const businessWriteKind = writeTarget?.kind ?? null;
      if (writeTarget) {
        // Every classified write needs a concrete case owner. Hand off only
        // the owned activation control's role/name, never the field value,
        // arguments, form action, or contents of the snapshot.
        if (!job.case_id) {
          const denial = actionDenied('BUSINESS_WRITE_REQUIRES_CASE');
          const ref = writeSnapshot
            ? makeExplorerWriteRefusal(
                writeSnapshot,
                writeTarget.node,
                writeTarget.kind,
              )
            : null;
          denial.message =
            '探索任务没有关联具体用例，不能执行已分类的业务写操作；请先规划用例。';
          // The trusted in-process grant path already checked snapshot/task
          // ownership. Never copy a raw DOM name, ID or URL into the trace.
          throw ref ? Object.assign(denial, { writeRefusal: ref }) : denial;
        }
        const hold = await this.readJobWriteHold(client, run, job, 'admission');
        if (hold?.unknown)
          throw new StorageError(
            'ACTION_OUTCOME_UNKNOWN',
            caseWriteHoldNote(hold),
          );
        if (hold?.pending)
          throw new StorageError(
            'ACTION_WRITE_PENDING',
            caseWriteHoldNote(hold),
          );
        await this.assertDedicatedRetestWriteBound(client, run, job.case_id);
      }
      const reservation = await this.reserve(client, scope, proof, 'action', {
        actions: 1,
      });
      const id = randomUUID();
      const redacted =
        call.name === 'navigate'
          ? { ...call, args: { url: displayUrl(call.args.url) } }
          : (call.name === 'click' || call.name === 'press') &&
              call.args.promptText !== undefined
            ? { ...call, args: { ...call.args, promptText: '[provided]' } }
            : call;
      await client.query(
        'INSERT INTO action_intents(id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,tool_call,business_write_kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [
          id,
          scope.projectId,
          run.id,
          job.id,
          proof.fencingToken,
          proof.contextVersion,
          reservation.id,
          redacted,
          businessWriteKind,
        ],
      );
      const seq = (
        await client.query(
          'SELECT COALESCE(max(seq),0)+1 n FROM steps WHERE project_id=$1 AND task_id=$2',
          [scope.projectId, job.id],
        )
      ).rows[0].n;
      let thought: string | null = null;
      if (typeof decisionNote === 'string' && decisionNote.trim()) {
        let saved: string[] = [];
        try {
          saved = await readSavedAuthValues(client, this.vault, run, proof);
          thought = cleanDecisionNote(decisionNote, saved);
        } catch {
          // An optional annotation must never weaken secret protection or
          // turn a valid browser decision into a malformed model response.
          thought = null;
        } finally {
          saved.length = 0;
        }
      }
      const step = parseContract('Step', {
        id: randomUUID(),
        runId: run.id,
        taskId: job.id,
        caseId: job.case_id,
        seq,
        toolName: call.name,
        status: 'running',
        ...(verifiedSource ? { regressionSource: verifiedSource } : {}),
        summary: 'Action intent persisted before execution',
        thought,
        targetDescription: businessWriteKind
          ? `${call.name} · ${businessWriteLabel(businessWriteKind)}`
          : call.name,
        evidenceRefs: [],
        createdAt: new Date().toISOString(),
        finishedAt: null,
      });
      await client.query(
        'INSERT INTO steps(id,project_id,run_id,task_id,case_id,action_id,seq,document) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [step.id, scope.projectId, run.id, job.id, job.case_id, id, seq, step],
      );
      await appendEvent(client, scope.projectId, run.id, 'step.recorded', step);
      return {
        id,
        step,
        reservation: verifiedSource
          ? { ...reservation, regressionSource: verifiedSource }
          : reservation,
        call,
        ...(businessWriteKind ? { businessWriteKind } : {}),
      };
    });
  }
  private async applyAuthCredentialBreaker(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    job: JobRow,
    run: Run,
    failure: unknown,
  ): Promise<boolean> {
    const session = (
      await client.query<{
        id: string;
        auth_profile_id: string;
        auth_profile_version: number;
        mode: string;
        status: string;
        end_reason: string | null;
      }>(
        `SELECT s.id,s.auth_profile_id,s.auth_profile_version,
                v.document->>'mode' AS mode,s.status,s.end_reason
         FROM auth_execution_sessions s JOIN auth_profile_versions v
           ON v.project_id=s.project_id AND v.auth_profile_id=s.auth_profile_id
          AND v.version=s.auth_profile_version
         WHERE s.project_id=$1 AND s.run_id=$2 AND s.task_id=$3
           AND s.fencing_token=$4 AND s.context_version=$5 AND s.purpose='initializer'`,
        [
          scope.projectId,
          run.id,
          job.id,
          proof.fencingToken,
          proof.contextVersion,
        ],
      )
    ).rows[0];
    if (
      isInvalidCredentialLoginFailure(failure) &&
      session &&
      ['agent', 'form'].includes(session.mode)
    ) {
      if (
        session.status === 'ended' &&
        session.end_reason === 'credentials_invalid'
      ) {
        const opened = await openAuthProfileLoginBreaker(client, {
          projectId: scope.projectId,
          profileId: session.auth_profile_id,
          version: session.auth_profile_version,
          sessionId: session.id,
        });
        return (
          opened ||
          (await authProfileLoginBreakerOpen(
            client,
            scope.projectId,
            session.auth_profile_id,
            session.auth_profile_version,
          ))
        );
      }
      const explicitRisk =
        typeof failure === 'object' &&
        failure !== null &&
        !Array.isArray(failure) &&
        (failure as { credentialRisk?: unknown }).credentialRisk === true;
      if (explicitRisk && ['allocated', 'active'].includes(session.status)) {
        // Persist cleanup + breaker atomically with the task result. The Worker
        // normally ends this session first; this is a fail-closed recovery if
        // that cleanup call failed transiently.
        await this.authExecution.endAuthSession(
          client,
          scope,
          proof,
          session.id,
          'credentials_invalid',
        );
        return authProfileLoginBreakerOpen(
          client,
          scope.projectId,
          session.auth_profile_id,
          session.auth_profile_version,
        );
      }
    }
    if (!session?.id) return false;
    return authProfileLoginBreakerOpen(
      client,
      scope.projectId,
      session.auth_profile_id,
      session.auth_profile_version,
    );
  }
  private applyAuthCredentialBreakerMessage(
    result: Record<string, unknown>,
  ): void {
    if (result['signInFailure'] && typeof result['signInFailure'] === 'object')
      result['signInFailure'] = {
        reasonCode: 'AUTH_FAILED',
        text: AUTH_PROFILE_BREAKER_MESSAGE,
      };
    const report = result['agentReport'];
    if (report && typeof report === 'object' && !Array.isArray(report))
      result['agentReport'] = {
        ...(report as Record<string, unknown>),
        status: 'blocked',
        summary: AUTH_PROFILE_BREAKER_MESSAGE,
        verified: [],
        gaps: [AUTH_PROFILE_BREAKER_MESSAGE],
        bug: null,
      };
    if (Array.isArray(result['warnings']))
      result['warnings'] = [AUTH_PROFILE_BREAKER_MESSAGE];
  }
  private async assertDedicatedRetestWriteBound(
    client: PoolClient,
    run: Run,
    caseId: string,
  ): Promise<void> {
    const named = run.effectiveConfig.retestFindingIds;
    if (run.effectiveConfig.taskIntent !== 'reproduce' || !named?.length)
      return;
    const link = (
      await client.query<{ finding_id: string | null }>(
        `SELECT document->>'retestOf' AS finding_id FROM run_cases
         WHERE project_id=$1 AND run_id=$2 AND id=$3`,
        [run.projectId, run.id, caseId],
      )
    ).rows[0]?.finding_id?.toLowerCase();
    // An explicit link is needed even before any prior write is held. A Save
    // granted to an unlinked retest would be invisible to future exact peers.
    if (link) {
      const groups = await resolveFindingGroups(client, run.projectId, named);
      if ([...groups.values()].some((group) => group.memberIds.includes(link)))
        return;
    }
    throw new StorageError(
      'BUSINESS_WRITE_REQUIRES_RETEST_LINK',
      '专项复测用例没有关联到点名的缺陷，不能执行已分类的业务写操作。',
    );
  }

  // A reproduction replays a Finding, not just its primary case. Merged
  // sightings can contribute another case with a write that has not settled.
  private async readJobWriteHold(
    client: PoolClient,
    run: Run,
    job: JobRow,
    scope: 'admission' | 'decision',
    linkedRetest = false,
  ): Promise<CaseWriteHold | undefined> {
    if (!job.case_id) return undefined;
    // The requested-Finding fallback for an unlinked case is an authorization
    // constraint, not evidence that an independent technical check did a write.
    const own =
      run.effectiveConfig.actionPolicy === 'approved_workflows' || linkedRetest
        ? (await readCaseWriteHolds(client, run, [job.case_id], scope)).get(
            job.case_id.toLowerCase(),
          )
        : undefined;
    if (
      own?.unknown ||
      job.role !== 'reproducer' ||
      job.document.summary !== 'reproduce'
    )
      return own;
    const id = job.result?.['findingId'];
    if (typeof id !== 'string') return own;
    const source = (await readFindingWriteHolds(client, run, [id], scope)).get(
      id.toLowerCase(),
    );
    return source?.unknown ? source : (own ?? source);
  }
  async recordAction(
    scope: WorkerScope,
    proof: LeaseProof,
    grant: ActionGrant,
    status: 'succeeded' | 'failed' | 'cancelled' | 'unknown',
    snapshot: BrowserSnapshot | null,
    evidence: string[] = [],
    reasonCode?: string | null,
    notDispatched?: true,
    noWriteObserved?: true,
  ): Promise<void> {
    return this.tx((client) =>
      this.recordActionIn(
        client,
        scope,
        proof,
        grant,
        status,
        snapshot,
        evidence,
        undefined,
        reasonCode,
        notDispatched,
        noWriteObserved,
      ),
    );
  }
  /** HTTP has no trusted snapshot or ActionGrant. Resolve its alias and all
   * metadata from the ledger, under the same lease/settlement transaction. */
  async recordHttpAction(
    scope: WorkerScope,
    proof: LeaseProof,
    actionOrStepId: string,
    input: ActionResult,
  ): Promise<string> {
    const payload = parseContract('ActionResult', input);
    return this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof);
      const byAction = (
        await client.query<{
          action_id: string;
          step_id: string;
          run_id: string;
          task_id: string;
          case_id: string | null;
          seq: number;
          document: unknown;
          tool_call: ToolCall;
          context_version: number;
        }>(
          `SELECT a.id AS action_id,s.id AS step_id,a.run_id,a.task_id,
                  s.case_id,s.seq,s.document,a.tool_call,a.context_version
           FROM action_intents a JOIN steps s
             ON s.project_id=a.project_id AND s.run_id=a.run_id
            AND s.task_id=a.task_id AND s.action_id=a.id
           WHERE a.project_id=$1 AND a.run_id=$2 AND a.task_id=$3 AND a.id=$4`,
          [scope.projectId, run.id, job.id, actionOrStepId],
        )
      ).rows[0];
      const row =
        byAction ??
        (
          await client.query<{
            action_id: string;
            step_id: string;
            run_id: string;
            task_id: string;
            case_id: string | null;
            seq: number;
            document: unknown;
            tool_call: ToolCall;
            context_version: number;
          }>(
            `SELECT a.id AS action_id,s.id AS step_id,a.run_id,a.task_id,
                  s.case_id,s.seq,s.document,a.tool_call,a.context_version
           FROM steps s JOIN action_intents a
             ON a.project_id=s.project_id AND a.run_id=s.run_id
            AND a.task_id=s.task_id AND a.id=s.action_id
           WHERE s.project_id=$1 AND s.run_id=$2 AND s.task_id=$3 AND s.id=$4`,
            [scope.projectId, run.id, job.id, actionOrStepId],
          )
        ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      const step = parseContract('Step', row.document);
      if (row.context_version !== proof.contextVersion)
        throw new StorageError('LEASE_EXPIRED');
      if (
        step.id !== row.step_id ||
        step.runId !== run.id ||
        step.taskId !== job.id ||
        step.caseId !== row.case_id ||
        row.case_id !== job.case_id ||
        step.seq !== row.seq ||
        step.toolName !== row.tool_call.name
      )
        throw new StorageError('VALIDATION_ERROR');
      // Full transport payload, including opaque client resultHash and raw
      // summary, participates only in a server-computed digest, never events.
      await this.recordActionIn(
        client,
        scope,
        proof,
        { id: row.action_id, step },
        payload.outcome,
        null,
        payload.evidenceRefs,
        hashPayload(payload),
      );
      return row.action_id;
    });
  }
  private async recordActionIn(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
    grant: Pick<ActionGrant, 'id' | 'step'>,
    status: 'succeeded' | 'failed' | 'cancelled' | 'unknown',
    snapshot: BrowserSnapshot | null,
    evidence: string[],
    transportFingerprint?: string,
    reasonCode?: string | null,
    notDispatched?: true,
    noWriteObserved?: true,
  ): Promise<void> {
    const { job, run } = await this.validateLease(client, scope, proof);
    const intent = (
      await client.query(
        'SELECT * FROM action_intents WHERE id=$1 AND project_id=$2 AND task_id=$3 FOR UPDATE',
        [grant.id, scope.projectId, job.id],
      )
    ).rows[0];
    if (!intent || intent.fencing_token !== String(proof.fencingToken))
      throw new StorageError('LEASE_EXPIRED');
    if (intent.auth_session_id !== null && intent.auth_session_id !== undefined)
      throw new StorageError('POLICY_DENIED');
    // No backfill: old intents without the grant-time classification and
    // failed non-write interactions are not business-write uncertainty.
    const write = intent.business_write_kind != null;
    const couldBeAmbiguous =
      write && (status === 'failed' || status === 'cancelled');
    // Only the in-process browser boundary can attest pre-dispatch. HTTP
    // results and older callers have no such evidence and fail closed.
    const provenUndispatched =
      couldBeAmbiguous &&
      transportFingerprint === undefined &&
      notDispatched === true;
    const outcome =
      couldBeAmbiguous && !provenUndispatched ? 'unknown' : status;
    // The in-process browser proved that a succeeded classified action used
    // no write channel in its observation window (no non-GET request, new
    // page, form submission or WebSocket frame). The intent keeps its
    // business_write_kind (replay safety, retries and model-outage deferral
    // still see a write); it is only marked so ledger counts and reports can
    // tell "opened a form, no write observed". HTTP results cannot attest it.
    const provenNoWrite =
      write &&
      status === 'succeeded' &&
      transportFingerprint === undefined &&
      noWriteObserved === true;
    const hash = hashPayload({
      status,
      snapshot,
      evidence,
      ...(transportFingerprint === undefined ? {} : { transportFingerprint }),
      ...(provenUndispatched ? { notDispatched: true } : {}),
      ...(provenNoWrite ? { noWriteObserved: true } : {}),
    });
    const recorded = (
      await client.query(
        'SELECT document FROM steps WHERE id=$1 AND action_id=$2',
        [grant.step.id, grant.id],
      )
    ).rows[0];
    if (!recorded) throw new StorageError('NOT_FOUND');
    const current = parseContract('Step', recorded.document);
    if (
      hashPayload(current.regressionSource ?? null) !==
      hashPayload(grant.step.regressionSource ?? null)
    )
      throw new StorageError('VALIDATION_ERROR');
    if (intent.outcome !== 'pending') {
      if (intent.result_hash !== hash)
        throw new StorageError('IDEMPOTENCY_CONFLICT');
      return;
    }
    if (snapshot) {
      parseContract('BrowserSnapshot', snapshot);
      if (snapshot.displayUrl.startsWith('http'))
        validateTarget(
          snapshot.displayUrl,
          run.effectiveConfig.allowedOrigins,
          this.protectedOrigins,
        );
      await client.query(
        'INSERT INTO page_snapshots(id,project_id,run_id,task_id,document) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING',
        [snapshot.snapshotId, scope.projectId, run.id, job.id, snapshot],
      );
    }
    const owned = (
      await client.query(
        'SELECT id FROM artifacts WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND id=ANY($4::uuid[])',
        [scope.projectId, run.id, job.id, evidence],
      )
    ).rows.map((row) => row.id);
    if (owned.length !== new Set(evidence).size)
      throw new StorageError('NOT_FOUND');
    await settleActionIntent(client, grant.id, outcome, hash, provenNoWrite);
    const step = settledStep(current, outcome, evidence, reasonCode);
    if (write && outcome === 'unknown')
      step.summary = '写操作结果未知，需人工核对。';
    if (provenNoWrite) step.summary = NO_WRITE_OBSERVED_SUMMARY;
    await client.query('UPDATE steps SET document=$2 WHERE id=$1', [
      step.id,
      step,
    ]);
    await this.settleIn(
      client,
      scope,
      proof,
      intent.reservation_id,
      { actions: 1 },
      outcome === 'unknown' ? 'unknown' : 'reported',
    );
    await appendEvent(client, scope.projectId, run.id, 'step.recorded', step);
  }
  async saveArtifact(
    scope: WorkerScope,
    proof: LeaseProof,
    input: Artifact,
  ): Promise<Artifact> {
    return this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof);
      const artifact = parseContract('Artifact', {
        ...input,
        projectId: scope.projectId,
        runId: run.id,
        taskId: job.id,
        caseId: job.case_id,
        contentUrl: `/api/v1/projects/${scope.projectId}/runs/${run.id}/artifacts/${input.id}/content`,
      });
      await client.query(
        "INSERT INTO artifacts(id,project_id,run_id,task_id,step_id,case_id,snapshot_id,document,retain_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '30 days')",
        [
          artifact.id,
          scope.projectId,
          run.id,
          job.id,
          artifact.stepId,
          artifact.caseId,
          artifact.snapshotId,
          artifact,
        ],
      );
      await appendEvent(
        client,
        scope.projectId,
        run.id,
        'artifact.updated',
        artifact,
      );
      return artifact;
    });
  }
  /**
   * Lock the last lease's job for a post-abort recording write. The fencing
   * token is the authority: a later lease increments it, so an older worker
   * cannot pass this check. A job that is still healthy and running is not
   * writable; cancellation, a termination reason, a context change or a
   * just-expired lease are the only abort states accepted here.
   */
  private async lockStoppedRecordingJob(
    client: PoolClient,
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<StoppedRecordingJobRow> {
    const job = (
      await client.query<StoppedRecordingJobRow>(
        `SELECT j.*,r.context_version AS context_version,r.status AS run_status,r.termination_reason AS run_termination_reason,clock_timestamp() AS recording_now
         FROM jobs j JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
         WHERE j.project_id=$1 AND j.id=$2 AND j.fencing_token=$3
           AND r.execution_mode='smoke'
           AND j.role IN ('explorer','executor','reproducer')
         FOR UPDATE OF j`,
        [scope.projectId, proof.taskId, proof.fencingToken],
      )
    ).rows[0];
    if (!job) throw new StorageError('LEASE_EXPIRED');
    if (
      job.result &&
      Object.prototype.hasOwnProperty.call(job.result, 'taskRecording')
    )
      throw new StorageError('IDEMPOTENCY_CONFLICT');
    const now = job.recording_now.getTime();
    const windowMs = 5 * 60_000;
    const finishedAt = job.finished_at?.getTime() ?? null;
    const leaseUntil = job.lease_until?.getTime() ?? null;
    if (['cancelled', 'interrupted', 'failed'].includes(job.status)) {
      if (finishedAt === null || finishedAt < now - windowMs)
        throw new StorageError('POLICY_DENIED');
      return job;
    }
    // budget_limit alone does not mean this reproducer is stopped: it may
    // still hold its original lease inside the bounded time-budget grace.
    // Do not poison its normal finish with a premature degraded recording.
    if (
      job.status === 'running' &&
      job.run_status === 'running' &&
      job.run_termination_reason === 'budget_limit' &&
      proof.contextVersion === job.context_version &&
      leaseUntil !== null &&
      leaseUntil > now
    ) {
      const run = await runDTO(client, scope.projectId, job.run_id);
      if (await this.inReproductionGrace(client, run, job))
        throw new StorageError('POLICY_DENIED');
    }
    const aborting =
      job.status === 'running' &&
      (['cancelling', 'cancelled', 'failed'].includes(job.run_status) ||
        [
          'budget_limit',
          'model_failure',
          'setup_failure',
          'user_cancel',
        ].includes(job.run_termination_reason ?? '') ||
        proof.contextVersion !== job.context_version ||
        (leaseUntil !== null &&
          leaseUntil <= now &&
          leaseUntil >= now - windowMs));
    if (!aborting) throw new StorageError('POLICY_DENIED');
    return job;
  }

  /**
   * Register replay assets (the images, fonts and stylesheets a recorded page
   * loaded) whose bytes the artifact store already wrote under the project's
   * content-addressed directory. Rows are per project and sha256 and never
   * change, so a later task that saw the same bytes inserts nothing. Allowed
   * like the recording they belong to: under the live lease, or under the last
   * fenced lease of a stopped task.
   */
  async saveReplayAssets(
    scope: WorkerScope,
    proof: LeaseProof,
    assets: readonly { sha256: string; mediaType: string; bytes: number }[],
    stopped = false,
  ): Promise<void> {
    if (assets.length === 0) return;
    await this.tx(async (client) => {
      if (stopped) await this.lockStoppedRecordingJob(client, scope, proof);
      else await this.validateLease(client, scope, proof);
      await client.query(
        `INSERT INTO replay_assets(project_id,sha256,media_type,bytes)
         SELECT $1,sha256,media_type,bytes
           FROM unnest($2::text[],$3::text[],$4::integer[]) AS a(sha256,media_type,bytes)
         ON CONFLICT (project_id,sha256) DO NOTHING`,
        [
          scope.projectId,
          assets.map((asset) => asset.sha256),
          assets.map((asset) => asset.mediaType),
          assets.map((asset) => asset.bytes),
        ],
      );
    });
  }

  /** Resolve the run directory for a stopped recording before writing bytes. */
  async stoppedRecordingTarget(
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<{ runId: string }> {
    return this.tx(async (client) => {
      const job = await this.lockStoppedRecordingJob(client, scope, proof);
      return { runId: job.run_id };
    });
  }

  /**
   * Attach the already-written stopped-recording artifacts and their
   * TaskRecording snapshot in one transaction. This is not a finish: job/case
   * statuses, verdicts and findings are untouched.
   */
  async saveStoppedRecording(
    scope: WorkerScope,
    proof: LeaseProof,
    entries: readonly StoppedRecordingArtifact[],
    recording: TaskRecording,
  ): Promise<void> {
    const parsedRecording = parseContract('TaskRecording', recording);
    if (
      parsedRecording.taskId !== proof.taskId ||
      !['degraded', 'missing'].includes(parsedRecording.status) ||
      entries.length === 0
    )
      throw new StorageError('VALIDATION_ERROR');
    await this.tx(async (client) => {
      const job = await this.lockStoppedRecordingJob(client, scope, proof);
      const inserted = new Map<string, Artifact['kind']>();
      for (const entry of entries) {
        const input = parseContract('Artifact', entry.artifact);
        if (
          input.projectId !== scope.projectId ||
          input.runId !== job.run_id ||
          input.taskId !== job.id ||
          !['rrweb', 'rrweb_assets', 'console', 'network'].includes(
            input.kind,
          ) ||
          !['available', 'degraded'].includes(input.status) ||
          input.redaction !== 'applied' ||
          entry.bytes.byteLength > 25 * 1024 * 1024 ||
          input.bytes !== entry.bytes.byteLength ||
          createHash('sha256').update(entry.bytes).digest('hex') !==
            input.sha256 ||
          inserted.has(input.id)
        )
          throw new StorageError('VALIDATION_ERROR');
        const artifact = parseContract('Artifact', {
          ...input,
          projectId: scope.projectId,
          runId: job.run_id,
          taskId: job.id,
          caseId: job.case_id,
          contentUrl: `/api/v1/projects/${scope.projectId}/runs/${job.run_id}/artifacts/${input.id}/content`,
        });
        await client.query(
          "INSERT INTO artifacts(id,project_id,run_id,task_id,step_id,case_id,snapshot_id,document,retain_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '30 days')",
          [
            artifact.id,
            scope.projectId,
            job.run_id,
            job.id,
            artifact.stepId,
            artifact.caseId,
            artifact.snapshotId,
            artifact,
          ],
        );
        await client.query(
          "INSERT INTO artifact_references(project_id,artifact_id,ref_kind,ref_id) VALUES($1,$2,'task',$3) ON CONFLICT DO NOTHING",
          [scope.projectId, artifact.id, job.id],
        );
        inserted.set(artifact.id, artifact.kind);
      }
      for (const [id, kind] of [
        [parsedRecording.rrwebArtifactId, 'rrweb'],
        [parsedRecording.consoleArtifactId, 'console'],
        [parsedRecording.networkArtifactId, 'network'],
        [parsedRecording.assetsArtifactId ?? null, 'rrweb_assets'],
      ] as const) {
        if (id !== null && inserted.get(id) !== kind)
          throw new StorageError('VALIDATION_ERROR');
      }
      await client.query(
        "UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||$2::jsonb WHERE id=$1",
        [job.id, JSON.stringify({ taskRecording: parsedRecording })],
      );
    });
  }
  async finish(
    scope: WorkerScope,
    proof: LeaseProof,
    result: Record<string, unknown>,
    submittedResults?: CriterionResult[],
    reason?: string,
  ): Promise<void> {
    // Hash the submitted payload, not the server-normalized diagnostics, and
    // retain the same idempotency value throughout a related-write wait.
    const resultHash = hashPayload({
      result,
      results: submittedResults ?? null,
      reason: reason ?? null,
    });
    const deadline = performance.now() + WRITE_HOLD_WAIT_MS;
    for (;;) {
      // A case may still be awaiting a related write. Every poll revalidates
      // its lease and releases the run lock before the delay. Case-less
      // finalizers use a durable wait and return the lease immediately.
      const waiting = await this.finishIn(
        scope,
        proof,
        result,
        submittedResults,
        reason,
        resultHash,
        deadline,
      );
      if (waiting !== 'write_pending') {
        if (waiting === 'reconcile')
          await this.reconcileWorkerFailureAfterFinish(scope, proof);
        return;
      }
      const remaining = deadline - performance.now();
      if (remaining > 0)
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(WRITE_HOLD_POLL_MS, remaining)),
        );
    }
  }
  private async finishIn(
    scope: WorkerScope,
    proof: LeaseProof,
    result: Record<string, unknown>,
    submittedResults: CriterionResult[] | undefined,
    reason: string | undefined,
    resultHash: string,
    writeWaitDeadline: number,
  ): Promise<'write_pending' | 'deferred' | 'reconcile' | void> {
    let shouldReconcile = false;
    let wasDeferred = false;
    const outcome = await this.tx(async (client) => {
      const existing = (
        await client.query<JobRow>(
          'SELECT j.* FROM jobs j JOIN task_leases l ON l.project_id=j.project_id AND l.task_id=j.id AND l.fencing_token=j.fencing_token WHERE j.id=$1 AND j.project_id=$2 AND l.token_hash=$3 AND l.worker_id=$4 AND j.fencing_token=$5 FOR UPDATE OF j',
          [
            proof.taskId,
            scope.projectId,
            hashToken(proof.leaseToken),
            scope.workerId,
            proof.fencingToken,
          ],
        )
      ).rows[0];
      if (existing?.document.summary === 'auth')
        throw new StorageError('POLICY_DENIED');
      const deferred = existing?.result?.['finalizerWriteWait'] as
        FinalizerWriteWait | undefined;
      if (
        existing &&
        (['succeeded', 'failed'].includes(existing.status) ||
          (existing.status === 'waiting' && deferred))
      ) {
        if (
          existing.status === 'waiting' &&
          deferred?.contextVersion !== proof.contextVersion
        )
          throw new StorageError('LEASE_EXPIRED');
        if (existing.result_hash !== resultHash)
          throw new StorageError('IDEMPOTENCY_CONFLICT');
        return;
      }
      // A budget stop denies new work, but must not discard a result from a
      // lease that was already running when the tick tried to cancel it.
      const { job, run } = await this.validateLease(
        client,
        scope,
        proof,
        false,
        true,
      );
      result = { ...result };
      if (
        result['signInFailure'] &&
        typeof result['signInFailure'] === 'object' &&
        (await this.applyAuthCredentialBreaker(
          client,
          scope,
          proof,
          job,
          run,
          result['signInFailure'],
        ))
      )
        this.applyAuthCredentialBreakerMessage(result);
      if (job.document.summary === 'auth')
        throw new StorageError('POLICY_DENIED');
      if (
        result['stage'] !== job.result?.['stage'] ||
        (job.case_id && !submittedResults)
      )
        throw new StorageError('VALIDATION_ERROR');
      const definition = job.case_id
        ? parseContract(
            'CaseDefinition',
            (
              await client.query(
                'SELECT document FROM run_cases WHERE id=$1 AND project_id=$2',
                [job.case_id, scope.projectId],
              )
            ).rows[0].document,
          )
        : undefined;
      const writeHold = definition
        ? await this.readJobWriteHold(
            client,
            run,
            job,
            'decision',
            !!definition.retestOf,
          )
        : undefined;
      if (
        !writeHold?.unknown &&
        writeHold?.pending &&
        writeHold.pending.taskId !== job.id &&
        !isRunStopping(run.terminationReason) &&
        performance.now() < writeWaitDeadline
      )
        return 'write_pending';
      const supplied = result['failure'] as { detail?: unknown } | undefined;
      result = { ...result };
      delete result['failure'];
      // Only the model reservation transaction can attribute a prompt to a job.
      delete result['promptVersion'];
      if (job.role === 'reproducer') {
        delete result['findingId'];
        delete result['interruptionReason'];
      }
      // This is an internal advisory record, not authority for a future
      // action. Validate the bounded shape before storing any Worker result.
      const refusedWrites = readExplorerWriteRefusals(
        result['exploreWriteRefusals'],
      );
      delete result['exploreWriteRefusals'];
      if (
        job.role === 'explorer' &&
        !job.case_id &&
        result['stage'] === 'explore' &&
        refusedWrites.length
      )
        result['exploreWriteRefusals'] = refusedWrites;
      if (
        reason &&
        parseAgentReport(
          result['agentReport'],
          definition
            ? {
                outline: definition.outline,
                criteria: definition.criteria.map(({ id, description }) => ({
                  id,
                  description,
                })),
              }
            : undefined,
        )?.status === 'blocked'
      ) {
        const outcome =
          typeof supplied?.detail === 'string'
            ? supplied.detail.split(':')[0]
            : undefined;
        const failure = taskFailure(reason, outcome);
        result = {
          ...result,
          failure,
          ...(supplied
            ? {
                agentReport: {
                  ...parseAgentReport(
                    result['agentReport'],
                    definition
                      ? {
                          outline: definition.outline,
                          criteria: definition.criteria.map(
                            ({ id, description }) => ({ id, description }),
                          ),
                        }
                      : undefined,
                  )!,
                  summary: failure.detail,
                  gaps: [failure.detail],
                },
              }
            : {}),
        };
      }
      let waitingConclusion: SessionConclusion | undefined;
      if (await this.sessions.read(client, run)) {
        if (result['stage'] === 'plan') {
          const failureCode = result['plannerFailureCode'];
          const failureHint = result['plannerFailureHint'];
          const providerStatus = result['plannerProviderStatus'];
          await this.sessions.applyPlan(
            client,
            run,
            job,
            result['decision'],
            typeof failureCode === 'string' ? failureCode : undefined,
            Array.isArray(failureHint) ? failureHint : undefined,
            typeof providerStatus === 'number' ? providerStatus : undefined,
          );
          if (result['authProfileBreakerBlocked'] === true) {
            const session = await this.sessions.read(client, run);
            if (
              session &&
              !session.coverageGaps.includes(AUTH_PROFILE_BREAKER_MESSAGE)
            )
              await this.sessions.write(client, run, {
                ...session,
                coverageGaps: [
                  ...session.coverageGaps,
                  AUTH_PROFILE_BREAKER_MESSAGE,
                ].slice(-100),
              });
            delete result['authProfileBreakerBlocked'];
          }
        }
        if (result['stage'] === 'finalize') {
          const conclusion = redactedConclusion(result['conclusion']);
          result['conclusion'] = conclusion;
          const waiting = await this.sessions.conclude(
            client,
            run,
            conclusion,
            isRunStopping(run.terminationReason)
              ? undefined
              : writeWaitDeadline,
          );
          if (waiting === 'write_pending') {
            if (job.role !== 'finalizer' || job.case_id)
              throw new StorageError('VALIDATION_ERROR');
            waitingConclusion = conclusion;
          }
        }
      }
      if (job.case_id && definition) {
        if (!submittedResults) throw new StorageError('VALIDATION_ERROR');
        // A current case's conclusion may depend on an actual linked source
        // or another case of the same Finding. Do not use the broader grant
        // fallback for an independent read-only technical smoke.
        const writeReason = writeHold?.unknown
          ? 'ACTION_OUTCOME_UNKNOWN'
          : writeHold?.pending
            ? 'ACTION_WRITE_PENDING'
            : null;
        const writeGap = writeHold?.unknown
          ? writeReconciliationNote(writeHold.unknown)
          : writeHold?.pending
            ? taskFailure('ACTION_WRITE_PENDING').detail
            : null;
        const results: CriterionResult[] = writeGap
          ? definition.criteria.map(({ id }) => ({
              criterionId: id,
              result: 'not_evaluated',
              reason: writeGap,
              evidenceRefs: [],
            }))
          : submittedResults;
        if (writeGap && writeReason) {
          reason = writeReason;
          result['failure'] = { code: reason, detail: writeGap };
          if (result['oracle'] === 'agent_report')
            result['agentReport'] = {
              status: 'blocked',
              summary: writeGap,
              verified: [],
              gaps: [writeGap],
              criteria: [],
              bug: null,
            };
        }
        const attempt = (
          await client.query(
            "SELECT * FROM case_attempts WHERE project_id=$1 AND run_id=$2 AND case_id=$3 AND task_id=$4 AND status='running' ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE",
            [scope.projectId, run.id, job.case_id, job.id],
          )
        ).rows[0];
        if (!attempt) throw new StorageError('VALIDATION_ERROR');
        const evidence = (
          await client.query(
            "SELECT id FROM artifacts WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND document->>'status' IN ('available','degraded') AND document->>'redaction' IN ('applied','not_needed')",
            [scope.projectId, run.id, job.id],
          )
        ).rows.map((row) => row.id as string);
        // Mo-style sessions: the executing agent's own report is the
        // verdict. Frozen regression replays keep their fixed oracle.
        const byAgent =
          run.executionMode === 'smoke' && result['oracle'] === 'agent_report';
        const report =
          byAgent && definition
            ? parseAgentReport(result['agentReport'], {
                outline: definition.outline,
                criteria: definition.criteria.map(({ id, description }) => ({
                  id,
                  description,
                })),
              })
            : byAgent
              ? parseAgentReport(result['agentReport'])
              : null;
        const reported = byAgent ? verdictFromReport(report, reason) : null;
        const ownedEvidence = new Set(evidence);
        // The verdict guard (storage migration 002) rejects two report/status
        // combinations with a 23514 that surfaces as VALIDATION_ERROR:
        //   - issue_found without any failed criterion result;
        //   - passed without every case criterion passed on owned evidence.
        // A model report can hold either shape (e.g. "issue_found" with the
        // unverifiable criterion left unknown). Neither shape means the case
        // did not run: keep the report, record what it really says, and say
        // why in gaps instead of failing the whole finish.
        const unmetCriteria = definition.criteria.filter(
          (criterion) =>
            !results.some(
              (entry) =>
                entry.criterionId === criterion.id &&
                entry.result === 'passed' &&
                entry.evidenceRefs.some((id) => ownedEvidence.has(id)),
            ),
        );
        const failedCriteria = unmetCriteria.filter((criterion) =>
          results.some(
            (entry) =>
              entry.criterionId === criterion.id && entry.result === 'failed',
          ),
        );
        const undecidedCriteria = unmetCriteria.filter(
          (criterion) => !failedCriteria.includes(criterion),
        );
        const hasFailedCriterion = results.some(
          (entry) => entry.result === 'failed',
        );
        const reportedStatus = reported?.status ?? null;
        // An issue the agent named in bug but could not tie to a failed
        // criterion is still a real observation. Keep issue_found and add a
        // synthetic failed criterion (agent_reported_issue) instead of
        // rewriting one of the agent's own results: readers match results by
        // definition criterion id and ignore the extra entry, while the guard
        // and the finding fallback accept it. Without a bug there is nothing
        // concrete to report, so the case is inconclusive.
        const agentIssue =
          reportedStatus === 'issue_found' && !hasFailedCriterion
            ? (report?.bug ?? null)
            : null;
        const status =
          writeReason === 'ACTION_WRITE_PENDING'
            ? 'inconclusive'
            : writeReason === 'ACTION_OUTCOME_UNKNOWN'
              ? 'blocked'
              : reportedStatus === 'issue_found' &&
                  !hasFailedCriterion &&
                  !agentIssue
                ? 'inconclusive'
                : reportedStatus === 'passed' && unmetCriteria.length > 0
                  ? 'inconclusive'
                  : (reportedStatus ??
                    verdictStatus(
                      definition,
                      results,
                      ownedEvidence,
                      reason === 'WORKER_INTERRUPTED' ? undefined : reason,
                    ));
        const criterionState = (criterion: { id: string }) => {
          const judged = results.find(
            (entry) => entry.criterionId === criterion.id,
          );
          if (!judged) return '未给出判定';
          if (
            judged.result === 'passed' &&
            !judged.evidenceRefs.some((id) => ownedEvidence.has(id))
          )
            return '判为 passed 但缺少本任务可用证据';
          return judged.result;
        };
        const statusCorrection =
          !writeGap && reportedStatus && status !== reportedStatus
            ? reportedStatus === 'issue_found'
              ? '报告把用例标记为 issue_found，但没有任何验收标准判为 failed，也没有报告具体缺陷；按 inconclusive 记录，具体观察见 summary/gaps。'
              : `报告把用例标记为 passed，但${[
                  ...failedCriteria.map(
                    (criterion) =>
                      `${criterion.id} 判为 failed（报告与验收标准自相矛盾）`,
                  ),
                  ...undecidedCriteria.map(
                    (criterion) =>
                      `${criterion.id} 未能判定（${criterionState(criterion)}），未计为通过`,
                  ),
                ].join('，')}；按 inconclusive 记录，具体观察见 summary/gaps。`
            : null;
        // CriterionResults is capped at 20, so a full list cannot take the
        // synthetic entry; fail the first criterion the agent did not pass
        // instead (falling back to the first one), which is also the fallback
        // the finding below uses when no listed criterion failed.
        const agentIssueRefs = [
          ...new Set(results.flatMap((entry) => entry.evidenceRefs)),
        ]
          .filter((ref) => ownedEvidence.has(ref))
          .slice(0, 30);
        const failedFallbackIndex = Math.max(
          0,
          results.findIndex((entry) => entry.result !== 'passed'),
        );
        const criterionResults = agentIssue
          ? results.length < 20
            ? [
                ...results,
                {
                  criterionId: 'agent_reported_issue',
                  result: 'failed' as const,
                  reason: `执行代理报告了缺陷：${agentIssue.title}`,
                  evidenceRefs: agentIssueRefs,
                },
              ]
            : results.map((entry, index) =>
                index === failedFallbackIndex
                  ? {
                      ...entry,
                      result: 'failed' as const,
                      reason: `执行代理报告了缺陷：${agentIssue.title}`,
                    }
                  : entry,
              )
          : results;
        const verdict = parseContract('Verdict', {
          id: randomUUID(),
          caseId: job.case_id,
          attemptId: attempt.id,
          status,
          reasonCode:
            writeReason ??
            (reported
              ? status === reported.status
                ? reported.reasonCode
                : status === 'inconclusive'
                  ? 'AGENT_INCONCLUSIVE'
                  : 'AGENT_BLOCKED'
              : (reason ??
                (status === 'passed'
                  ? 'OBSERVED'
                  : status === 'issue_found'
                    ? 'CRITERION_FAILED'
                    : 'INSUFFICIENT_EVIDENCE'))),
          summary:
            writeGap ??
            reported?.summary ??
            reason ??
            'Fixed criteria evaluated against owned observations',
          criterionResults,
          gaps: [
            // The platform correction goes first so a report with 30 gaps of
            // its own cannot push the explanation out of the list.
            ...(statusCorrection ? [statusCorrection] : []),
            ...(writeGap
              ? [writeGap]
              : (reported?.gaps ??
                (status === 'passed' || status === 'issue_found'
                  ? []
                  : [reason ?? 'Criteria not fully evaluated']))),
          ].slice(0, 30),
          ...(reported ? { verified: reported.verified } : {}),
          createdAt: new Date().toISOString(),
        });
        await client.query(
          'INSERT INTO verdicts(id,project_id,case_id,attempt_id,document,payload_hash,fencing_token) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [
            verdict.id,
            scope.projectId,
            job.case_id,
            attempt.id,
            verdict,
            hashPayload(verdict),
            proof.fencingToken,
          ],
        );
        await client.query(
          "UPDATE case_attempts SET status='completed',finished_at=clock_timestamp() WHERE id=$1",
          [attempt.id],
        );
        await appendEvent(client, scope.projectId, run.id, 'case.result', {
          definition,
          outcome: status,
          verdict,
        });
        if (job.role === 'executor' && status === 'issue_found') {
          // An agent may report an issue outside any one listed criterion.
          const failed =
            definition.criteria.find((k) =>
              results.some(
                (r) => r.criterionId === k.id && r.result === 'failed',
              ),
            ) ?? definition.criteria[0]!;
          // Only this attempt's usable material may back the finding; a stray
          // reference is dropped rather than failing the agent's report.
          const refs = [
            ...new Set(results.flatMap((r) => r.evidenceRefs)),
          ].filter((ref) => evidence.includes(ref));
          const sessionManaged =
            (await this.sessions.read(client, run)) !== null;
          const fingerprint = sessionManaged
            ? hashPayload({
                entryUrl: job.result?.['entryUrl'] ?? run.targetUrl,
                requiresLogin: definition.requiresLogin !== false,
                preconditions: definition.preconditions,
                outline: definition.outline,
                criterion: {
                  kind: failed.kind,
                  sourceKind: failed.sourceKind,
                  sourceRef: failed.sourceRef,
                  description: failed.description
                    .trim()
                    .replace(/\s+/g, ' ')
                    .toLowerCase(),
                  locator: failed.locator,
                  expectedValue: failed.expectedValue,
                },
              })
            : hashPayload([definition.id, failed.id]);
          const duplicate = sessionManaged
            ? (
                await client.query<{ id: string; document: unknown }>(
                  "SELECT id,document FROM findings WHERE project_id=$1 AND run_id=$2 AND fingerprint=$3 AND status IN ('suspected','confirmed') AND COALESCE(document->>'triageDisposition','open')<>'duplicate' AND document->>'duplicateOf' IS NULL ORDER BY id LIMIT 1 FOR UPDATE",
                  [scope.projectId, run.id, fingerprint],
                )
              ).rows[0]
            : undefined;
          if (duplicate) {
            const old = parseContract('Finding', duplicate.document);
            const grouped = parseContract('Finding', {
              ...old,
              version: old.version + 1,
              caseIds: [...new Set([...old.caseIds, definition.id])],
              evidenceRefs: [...new Set([...old.evidenceRefs, ...refs])],
            });
            await client.query(
              'UPDATE findings SET version=version+1,document=$2 WHERE id=$1 AND project_id=$3',
              [old.id, grouped, scope.projectId],
            );
            await linkMergedFindingEvidence(client, run, old.id, refs);
            await appendEvent(
              client,
              scope.projectId,
              run.id,
              'finding.updated',
              grouped,
            );
          } else {
            const finding = parseContract('Finding', {
              id: randomUUID(),
              runId: run.id,
              caseIds: [definition.id],
              kind: 'functional',
              status: 'suspected',
              title: report?.bug?.title || definition.title,
              severity: 'medium',
              expected: report?.bug?.expected || failed.description,
              actual:
                report?.bug?.actual ||
                report?.summary ||
                'Fixed sourced criterion failed',
              expectedSource: failed.sourceKind,
              // The steps the agent actually took when it has them; the plan
              // outline (with its platform navigate line made readable) else.
              reproSteps: report?.bug?.steps?.length
                ? report.bug.steps
                : definition.outline.map(readableStep),
              evidenceRefs: refs,
              reproductionRef: null,
              triageDisposition: 'open',
              version: 1,
            });
            await client.query(
              "INSERT INTO findings(id,project_id,run_id,case_id,original_attempt_id,criteria_hash,fingerprint,kind,status,expected_source,document) VALUES($1,$2,$3,$4,$5,$6,$7,'functional','suspected',$8,$9)",
              [
                finding.id,
                scope.projectId,
                run.id,
                definition.id,
                attempt.id,
                criteriaHash(definition),
                fingerprint,
                failed.sourceKind,
                finding,
              ],
            );
            for (const ref of refs)
              await client.query(
                'INSERT INTO finding_evidence(project_id,finding_id,artifact_id) VALUES($1,$2,$3)',
                [scope.projectId, finding.id, ref],
              );
            await appendEvent(
              client,
              scope.projectId,
              run.id,
              'finding.updated',
              finding,
            );
          }
        }
        if (job.role === 'reproducer') {
          const findingId = job.result?.['findingId'];
          const row = (
            await client.query(
              'SELECT * FROM findings WHERE id=$1 AND project_id=$2 FOR UPDATE',
              [findingId, scope.projectId],
            )
          ).rows[0];
          if (!row || row.criteria_hash !== criteriaHash(definition))
            throw new StorageError('VALIDATION_ERROR');
          const refs = [...new Set(results.flatMap((r) => r.evidenceRefs))];
          // Do not trust the caller's freshContext declaration. The server
          // owns attempt/context identities and both sets of artifact links.
          const original = (
            await client.query<{
              context_id: string;
              verdict_status: string | null;
            }>(
              `SELECT a.context_id,v.document->>'status' AS verdict_status
               FROM case_attempts a
               LEFT JOIN verdicts v ON v.project_id=a.project_id
                 AND v.case_id=a.case_id AND v.attempt_id=a.id AND v.valid=true
               WHERE a.project_id=$1 AND a.run_id=$4 AND a.id=$2 AND a.case_id=$3`,
              [scope.projectId, row.original_attempt_id, job.case_id, run.id],
            )
          ).rows[0];
          if (
            !original ||
            original.context_id === attempt.context_id ||
            row.original_attempt_id === attempt.id
          )
            throw new StorageError('VALIDATION_ERROR');
          const originalRefs = new Set<string>(
            (
              await client.query<{ artifact_id: string }>(
                'SELECT artifact_id FROM finding_evidence WHERE project_id=$1 AND finding_id=$2',
                [scope.projectId, findingId],
              )
            ).rows.map((r) => r.artifact_id),
          );
          const independentEvidence =
            original.verdict_status === 'issue_found' &&
            originalRefs.size > 0 &&
            refs.length > 0 &&
            refs.every((ref) => !originalRefs.has(ref));
          const outcome =
            status === 'issue_found' && independentEvidence
              ? 'reproduced'
              : status === 'passed' && independentEvidence
                ? 'not_reproduced'
                : 'blocked';
          const failure = result['failure'] as ReproductionFailure | undefined;
          const retry =
            outcome === 'blocked' && failure
              ? await this.prepareReproductionRetry(client, run, job, failure)
              : undefined;
          if (retry)
            await this.recordReproductionReceipt(client, run, job, { retry });
          // A deterministic blocked verdict on attempt two must still retain
          // the first transient failure; its own report explains the blocker.
          const blockedFailure =
            outcome === 'blocked'
              ? (failure ?? taskFailure('REPRODUCTION_BLOCKED'))
              : undefined;
          const failureSummary = blockedFailure
            ? (await this.reproductionFailureSummary(
                client,
                run,
                job,
                blockedFailure,
              )) + (!failure && report?.summary ? `\n${report.summary}` : '')
            : null;
          const reproduction = parseContract('Reproduction', {
            id: randomUUID(),
            findingId,
            taskId: job.id,
            outcome,
            freshContext: true,
            summary:
              failureSummary ||
              report?.summary ||
              `Independent reproduction: ${outcome}`,
            evidenceRefs: refs,
            createdAt: new Date().toISOString(),
          });
          await client.query(
            'INSERT INTO reproductions(id,project_id,run_id,finding_id,task_id,attempt_id,criteria_hash,fresh_context,outcome,document) VALUES($1,$2,$3,$4,$5,$6,$7,true,$8,$9)',
            [
              reproduction.id,
              scope.projectId,
              run.id,
              findingId,
              job.id,
              attempt.id,
              row.criteria_hash,
              outcome,
              reproduction,
            ],
          );
          for (const ref of refs)
            await client.query(
              'INSERT INTO reproduction_evidence(project_id,reproduction_id,artifact_id) VALUES($1,$2,$3)',
              [scope.projectId, reproduction.id, ref],
            );
          const f = parseContract('Finding', row.document);
          const recording = await reproductionRecordingIn(client, {
            projectId: scope.projectId,
            runId: run.id,
            taskId: job.id,
            reproductionId: reproduction.id,
            finding: f,
            outcome,
            taskRecording: result['taskRecording'],
            anchors: report?.reproStepActions,
          });
          const updated = {
            ...f,
            recording,
            ...(failureSummary && !retry
              ? { actual: `${f.actual}\n${failureSummary}` }
              : {}),
            // Reproduced by an independent agent from a clean start: confirmed.
            status:
              outcome === 'reproduced' && independentEvidence
                ? 'confirmed'
                : outcome === 'not_reproduced'
                  ? 'unconfirmed'
                  : retry
                    ? 'suspected'
                    : 'blocked',
            reproductionRef: reproduction.id,
            version: f.version + 1,
          };
          await client.query(
            'UPDATE findings SET status=$2,reproduction_id=$3,version=version+1,document=$4 WHERE id=$1',
            [findingId, updated.status, reproduction.id, updated],
          );
          await appendEvent(
            client,
            scope.projectId,
            run.id,
            'finding.updated',
            updated,
          );
        }
      }
      if (
        (
          await client.query(
            "SELECT 1 FROM action_intents WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND outcome='pending' LIMIT 1",
            [scope.projectId, run.id, job.id],
          )
        ).rowCount
      )
        throw new StorageError('VALIDATION_ERROR');
      await this.pulse(client, scope.projectId, run.id);
      await this.releaseSlots(client, scope.projectId, job.id);
      const importDeadline = await this.authImportService.endTask(
        client,
        scope,
        proof,
      );
      // A task that signed in itself releases its account with its result.
      await this.authExecution.endTaskSignIn(
        client,
        scope.projectId,
        job.id,
        'task_finished',
      );
      if (waitingConclusion) {
        // Accept the result under the current fence, then release the worker.
        // Tick may resume this exact publication, but cannot accept a new
        // conclusion or issue new work under the released lease.
        const now = await this.assertFinishLeaseLive(client, scope, proof);
        const finalizerWriteWait: FinalizerWriteWait = {
          contextVersion: proof.contextVersion,
          fencingToken: proof.fencingToken,
          deadlineMs:
            now.getTime() + Math.max(0, writeWaitDeadline - performance.now()),
          conclusion: waitingConclusion,
        };
        await client.query(
          "UPDATE jobs SET status='waiting',lease_until=NULL,result=$2,result_hash=$3 WHERE id=$1",
          [job.id, { ...job.result, finalizerWriteWait }, resultHash],
        );
        await appendEvent(client, scope.projectId, run.id, 'task.updated', {
          ...job.document,
          status: 'waiting',
        });
        wasDeferred = true;
      } else {
        // A finalizer has no verdict trigger to catch expiry during the
        // conclusion reads. Recheck before committing that publication too.
        if (job.role === 'finalizer')
          await this.assertFinishLeaseLive(client, scope, proof);
        await this.recordTaskSuccess(
          client,
          run,
          job,
          { ...job.result, ...result },
          resultHash,
        );
      }
      await client.query(
        'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2',
        [job.id, proof.fencingToken],
      );
      await this.pulse(client, scope.projectId, run.id);
      if (importDeadline) {
        const now = (
          await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')
        ).rows[0]!.now;
        if (now >= importDeadline) throw new StorageError('LEASE_EXPIRED');
      }
      if (
        !waitingConclusion &&
        !isLocalRecovery(job) &&
        run.terminationReason === 'worker_failure'
      )
        shouldReconcile = true;
      if (
        ['explore', 'execute', 'reproduce', 'recover'].includes(
          String(result['stage']),
        )
      ) {
        const current = await runDTO(client, scope.projectId, run.id);
        if (
          current.status === 'running' &&
          !isRunStopping(current.terminationReason) &&
          current.budgetUsed.activeSeconds <
            current.effectiveConfig.budget.maxActiveSeconds
        ) {
          const jobs = (
            await client.query<JobRow>(
              'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2',
              [scope.projectId, run.id],
            )
          ).rows;
          // Use real job states; only report closure is deferred here. Tick
          // owns admission after the input gate, even when the ledger is clear.
          const receipts = await this.reproductionReceipts(
            client,
            current,
            jobs,
          );
          const dispatchPending = jobs.some((j) => {
            const receipt = receipts.get(j.id);
            return (
              !!reproductionTarget(j) &&
              ((j.status === 'interrupted' && !receipt?.cleaned) ||
                this.reproductionRetryOpen(j, jobs, receipt))
            );
          });
          await this.advanceWithReproductionGate(
            client,
            current,
            jobs,
            dispatchPending,
            true,
          );
        }
      }
      return wasDeferred ? 'deferred' : undefined;
    });
    return outcome ?? (shouldReconcile ? 'reconcile' : undefined);
  }
  private async recordTaskSuccess(
    client: PoolClient,
    run: Run,
    job: JobRow,
    result: Record<string, unknown>,
    resultHash: string,
  ): Promise<void> {
    const durableSharedMetadata = Object.fromEntries(
      [
        'authContextId',
        'sharedAuthCaptureLeader',
        'sharedAuthStateRetryCount',
        'authExpiryReadRetryCount',
        'authExpiryReadFailure',
      ].flatMap((key) =>
        job.result && Object.hasOwn(job.result, key)
          ? [[key, job.result[key]]]
          : [],
      ),
    );
    const persistedResult = { ...result, ...durableSharedMetadata };
    const finishTime = (
      await client.query<{ started_at: Date | null; finished_at: Date | null }>(
        "UPDATE jobs SET status='succeeded',result=$2,result_hash=$3,finished_at=clock_timestamp() WHERE id=$1 RETURNING started_at,finished_at",
        [job.id, persistedResult, resultHash],
      )
    ).rows[0];
    await appendEvent(client, run.projectId, run.id, 'task.updated', {
      ...job.document,
      status: 'succeeded',
      elapsedSeconds:
        finishTime?.started_at && finishTime?.finished_at
          ? Math.max(
              1,
              Math.ceil(
                (new Date(finishTime.finished_at).getTime() -
                  new Date(finishTime.started_at).getTime()) /
                  1000,
              ),
            )
          : 0,
    });
  }
  private async resumeFinalizer(
    client: PoolClient,
    run: Run,
    job: JobRow,
  ): Promise<void> {
    const wait = job.result?.['finalizerWriteWait'] as
      FinalizerWriteWait | undefined;
    if (job.status !== 'waiting' || job.role !== 'finalizer' || !wait) return;
    // Tick holds the job and run rows. Only an already accepted, released
    // fence may resume on its original context. Its lease is no longer live.
    if (
      run.status !== 'running' ||
      run.phase !== 'finalize' ||
      wait.contextVersion !== run.contextVersion ||
      wait.fencingToken !== Number(job.fencing_token) ||
      job.lease_until !== null ||
      !job.result_hash ||
      !Number.isFinite(wait.deadlineMs)
    ) {
      await this.interrupt(client, run, job, 'interrupted');
      job.status = 'interrupted';
      return;
    }
    const now = (
      await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')
    ).rows[0]!.now;
    // A v5 parked conclusion may predate the full quote redactor. Use the
    // same normalized text as a fresh finish, without changing its hash.
    // v5 rows may have been cut at the original field limit while still
    // carrying an incomplete credential tail. Keep the submitted hash.
    const conclusion = redactedConclusion(wait.conclusion, true);
    const waiting = await this.sessions.conclude(
      client,
      run,
      conclusion,
      performance.now() + Math.max(0, wait.deadlineMs - now.getTime()),
    );
    if (waiting === 'write_pending') return;
    const { finalizerWriteWait: _wait, ...result } = job.result!;
    await this.recordTaskSuccess(
      client,
      run,
      job,
      { ...result, conclusion },
      job.result_hash,
    );
  }
  /** Caller holds the run lock. Persist the one cutoff window in immutable
   * audit_log, not a new migration or a worker-supplied result field. */
  async checkTimeBudget(client: PoolClient, run: Run): Promise<Run> {
    if (
      run.status !== 'running' ||
      (run.terminationReason && run.terminationReason !== 'worker_failure') ||
      run.budgetUsed.activeSeconds < run.effectiveConfig.budget.maxActiveSeconds
    )
      return run;
    if (graceEligibleRun(run) && (await this.sessions.read(client, run))) {
      const clock = (
        await client.query<{
          now: Date;
          sample: { sampleAt: number; carry: number } | null;
        }>(
          `SELECT clock_timestamp() AS now,
         COALESCE(
           (SELECT active_sample FROM run_budgets
            WHERE project_id=$1 AND run_id=$2),
           (SELECT redacted_summary FROM audit_log
            WHERE project_id=$1 AND object_id=$2 AND action='active.sample'
            ORDER BY created_at DESC,id DESC LIMIT 1)
         ) AS sample`,
          [run.projectId, run.id],
        )
      ).rows[0]!;
      const deadline = graceDeadline(
        run.budgetUsed.activeSeconds + (clock.sample?.carry ?? 0),
        run.effectiveConfig.budget.maxActiveSeconds,
        new Date(clock.sample?.sampleAt ?? clock.now),
      );
      const cutoff = new Date(
        Date.parse(deadline) - REPRODUCTION_BUDGET_GRACE_SECONDS * 1000,
      ).toISOString();
      const eligible = (
        await client.query<{ id: string; fencing_token: string }>(
          `SELECT id,fencing_token FROM jobs WHERE project_id=$1 AND run_id=$2
         AND role='reproducer' AND document->>'summary'='reproduce'
         AND status='running' AND started_at<=$3::timestamptz AND lease_until>clock_timestamp()`,
          [run.projectId, run.id, cutoff],
        )
      ).rows;
      await client.query(
        `INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at)
         VALUES($1,actor_id(),'reproduction.grace',$2,'ok',$3,clock_timestamp())`,
        [run.projectId, run.id, { deadline, tasks: eligible }],
      );
    }
    return this.change(client, run, 'running', run.phase, 'budget_limit');
  }
  async inReproductionGrace(
    client: PoolClient,
    run: Run,
    job: JobRow,
  ): Promise<boolean> {
    if (
      run.status !== 'running' ||
      run.terminationReason !== 'budget_limit' ||
      job.status !== 'running' ||
      job.role !== 'reproducer' ||
      job.document.summary !== 'reproduce'
    )
      return false;
    const row = (
      await client.query<{
        redacted_summary: {
          deadline: string;
          tasks: { id: string; fencing_token: string }[];
        };
        now: Date;
      }>(
        `SELECT redacted_summary,clock_timestamp() AS now FROM audit_log
         WHERE project_id=$1 AND object_id=$2 AND action='reproduction.grace'
         ORDER BY created_at DESC,id DESC LIMIT 1`,
        [run.projectId, run.id],
      )
    ).rows[0];
    return Boolean(
      row &&
      Date.parse(row.redacted_summary.deadline) > row.now.getTime() &&
      row.redacted_summary.tasks.some(
        (task) =>
          task.id === job.id &&
          String(task.fencing_token) === String(job.fencing_token),
      ),
    );
  }
  async stoppedTaskMayFinish(
    client: PoolClient,
    run: Run,
    job: JobRow,
  ): Promise<boolean> {
    if (run.status !== 'running') return false;
    if (run.terminationReason === 'budget_limit')
      return this.inReproductionGrace(client, run, job);
    return (
      isLocalRecoveryStop(run.terminationReason) &&
      job.status === 'running' &&
      isLocalRecovery(job) &&
      (await localRecoveryOpen(client, run.projectId, run.id))
    );
  }
  pulse(client: PoolClient, projectId: string, runId: string): Promise<void> {
    return pulseActiveTime(client, projectId, runId);
  }
  async releaseSlots(
    client: PoolClient,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    await client.query(
      "UPDATE budget_reservations SET status='released',charged='{}' WHERE project_id=$1 AND task_id=$2 AND kind='concurrency' AND status='reserved'",
      [projectId, taskId],
    );
  }
  async cancel(actor: Actor, projectId: string, runId: string): Promise<Run> {
    return this.db.actor(actor, async (client) => {
      await authorize(client, projectId, 'run');
      await client.query(
        'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE',
        [projectId, runId],
      );
      const run = await runDTO(client, projectId, runId);
      if (TERMINAL.has(run.status) || run.status === 'cancelling') return run;
      return this.change(client, run, 'cancelling', run.phase, 'user_cancel');
    });
  }
  async waitForInput(
    scope: WorkerScope,
    proof: LeaseProof,
    kind: InputRequest['kind'],
    prompt: string,
    expiresMs = 60000,
    options?: string[],
    sessionDecision?: unknown,
  ): Promise<InputRequest> {
    return this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof);
      if (kind === 'clarification' && sessionDecision !== undefined) {
        const profile = (
          await client.query<{
            auth_profile_id: string;
            auth_profile_version: number;
          }>(
            `SELECT p.id AS auth_profile_id,p.version AS auth_profile_version
             FROM runs r JOIN auth_profiles p ON p.project_id=r.project_id
               AND p.id=r.auth_profile_id AND p.deleted_at IS NULL AND NOT p.revoked
             WHERE r.project_id=$1 AND r.id=$2 FOR SHARE OF p`,
            [scope.projectId, run.id],
          )
        ).rows[0];
        if (
          profile &&
          (await authProfileLoginBreakerOpen(
            client,
            scope.projectId,
            profile.auth_profile_id,
            profile.auth_profile_version,
          ))
        )
          throw new StorageError('RATE_LIMITED', AUTH_PROFILE_BREAKER_MESSAGE);
      }
      if (
        !Number.isSafeInteger(expiresMs) ||
        expiresMs < 1 ||
        // A Mo-style question waits for the user; waiting time is not active.
        expiresMs > 86400000
      )
        throw new StorageError('VALIDATION_ERROR');
      const input = parseContract('InputRequest', {
        id: randomUUID(),
        runId: run.id,
        kind,
        status: 'pending',
        prompt,
        expiresAt: new Date(Date.now() + expiresMs).toISOString(),
        version: 1,
        ...(options?.length ? { options } : {}),
      });
      if (sessionDecision !== undefined) {
        if (
          kind !== 'clarification' ||
          job.role !== 'coordinator' ||
          job.result?.['stage'] !== 'plan'
        )
          throw new StorageError('FORBIDDEN');
        const { decision } = parseSessionDecision(sessionDecision);
        if (
          decision.action !== 'ask' ||
          decision.question?.trim() !== prompt.trim() ||
          decision.cases.length ||
          decision.exploreTargets.length
        )
          throw new StorageError('VALIDATION_ERROR');
        // A question must not discard this round's finding review. Apply it
        // in the same transaction before releasing the manager's lease.
        await this.sessions.applyPlan(client, run, job, sessionDecision);
      }
      await client.query(
        'INSERT INTO input_requests(id,project_id,run_id,version,document) VALUES($1,$2,$3,1,$4)',
        [input.id, scope.projectId, run.id, input],
      );
      await this.pulse(client, scope.projectId, run.id);
      await client.query(
        "UPDATE jobs SET status='waiting',result=result||$2::jsonb WHERE id=$1",
        [
          job.id,
          JSON.stringify({ inputId: input.id, previousPhase: run.phase }),
        ],
      );
      await client.query(
        'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1',
        [job.id],
      );
      await this.releaseSlots(client, scope.projectId, job.id);
      await this.pulse(client, scope.projectId, run.id);
      await appendEvent(
        client,
        scope.projectId,
        run.id,
        'input.requested',
        input,
      );
      if (
        !(
          await client.query(
            "SELECT 1 FROM jobs WHERE project_id=$1 AND run_id=$2 AND status IN ('queued','running') LIMIT 1",
            [scope.projectId, run.id],
          )
        ).rowCount
      )
        await this.change(client, run, 'awaiting_input');
      return input;
    });
  }
  async resolveClarification(
    actor: Actor,
    projectId: string,
    inputId: string,
    expectedVersion: number,
    text?: string,
    decision: 'provide' | 'approve' | 'reject' = 'provide',
  ): Promise<InputRequest> {
    return this.db.actor(actor, async (client) => {
      await authorize(client, projectId, 'run');
      const candidate = (
        await client.query(
          'SELECT run_id FROM input_requests WHERE project_id=$1 AND id=$2',
          [projectId, inputId],
        )
      ).rows[0];
      if (!candidate) throw new StorageError('NOT_FOUND');
      const jobs = (
        await client.query<JobRow>(
          "SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 AND result->>'inputId'=$3 FOR UPDATE",
          [projectId, candidate.run_id, inputId],
        )
      ).rows;
      await client.query(
        'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE',
        [projectId, candidate.run_id],
      );
      const run = await runDTO(client, projectId, candidate.run_id);
      const row = (
        await client.query(
          'SELECT document FROM input_requests WHERE project_id=$1 AND id=$2 FOR UPDATE',
          [projectId, inputId],
        )
      ).rows[0];
      const input = parseContract('InputRequest', row.document);
      if (
        input.version !== expectedVersion ||
        input.status !== 'pending' ||
        Date.parse(input.expiresAt) <= Date.now()
      )
        throw new StorageError('VERSION_CONFLICT');
      if (
        input.kind !== 'clarification' ||
        TERMINAL.has(run.status) ||
        run.status === 'cancelling'
      )
        throw new StorageError('VALIDATION_ERROR');
      const updated = {
        ...input,
        status: decision === 'reject' ? 'rejected' : 'resolved',
        version: input.version + 1,
      };
      if (decision !== 'reject' && text?.trim())
        await client.query(
          'INSERT INTO run_messages(id,project_id,run_id,actor_id,context_version,redacted_text) VALUES($1,$2,$3,$4,$5,$6)',
          [
            randomUUID(),
            projectId,
            run.id,
            actor.userId,
            run.contextVersion,
            text.trim(),
          ],
        );
      await client.query(
        'UPDATE input_requests SET document=$2,version=version+1,actor_id=actor_id() WHERE id=$1',
        [inputId, updated],
      );
      for (const job of jobs) {
        if (job.status !== 'waiting') continue;
        if (decision === 'reject') {
          await this.interrupt(client, run, job, 'cancelled');
          continue;
        }
        const acted = (
          await client.query(
            'SELECT 1 FROM action_intents WHERE project_id=$1 AND run_id=$2 AND task_id=$3 LIMIT 1',
            [projectId, run.id, job.id],
          )
        ).rowCount;
        if (acted) {
          await client.query(
            'UPDATE jobs SET result=result||\'{"interruptionReason":"user_input"}\'::jsonb WHERE id=$1',
            [job.id],
          );
          await this.interrupt(client, run, job, 'interrupted');
        } else {
          await client.query(
            "UPDATE case_attempts SET status='interrupted',finished_at=clock_timestamp() WHERE project_id=$1 AND run_id=$2 AND case_id=$4 AND task_id=$3 AND status='running'",
            [projectId, run.id, job.id, job.case_id],
          );
          await client.query(
            "UPDATE jobs SET status='queued',result=result||'{\"inputId\":null}'::jsonb WHERE id=$1",
            [job.id],
          );
          await appendEvent(client, projectId, run.id, 'task.updated', {
            ...job.document,
            status: 'queued',
          });
        }
      }
      if (run.status === 'awaiting_input')
        await this.change(client, run, 'running', run.phase);
      if (decision === 'reject') {
        const session = await this.sessions.read(client, run);
        if (session)
          await this.sessions.write(client, run, {
            ...session,
            status: 'finalizing',
            planningStopped: true,
            coverageGaps: [
              ...session.coverageGaps,
              '用户拒绝补充信息，未完成的范围保留在报告中。',
            ].slice(0, 100),
          });
      }
      await appendEvent(client, projectId, run.id, 'input.resolved', updated);
      await audit(
        client,
        'input.acknowledged',
        inputId,
        projectId,
        updated.version,
      );
      return parseContract('InputRequest', updated);
    });
  }
  private async prefetchFinalization(
    client: PoolClient,
    projectId: string,
    runId: string,
  ): Promise<FinalizationPrefetch> {
    const before = (
      await client.query<{
        event_seq: string;
        version: number;
        status: Run['status'];
        phase: Run['phase'];
        termination_reason: Run['terminationReason'];
      }>(
        'SELECT event_seq,version,status,phase,termination_reason FROM runs WHERE project_id=$1 AND id=$2',
        [projectId, runId],
      )
    ).rows[0];
    if (!before)
      return {
        eventSeq: '',
        version: -1,
        status: 'failed',
        phase: 'finalize',
        terminationReason: null,
        valid: false,
        summaryRows: null,
        workerFailureUnresolved: null,
      };
    const needsJobs =
      before.status === 'cancelling' ||
      before.termination_reason !== null ||
      ['finalize', 'preflight', 'auth', 'plan'].includes(before.phase);
    if (!needsJobs) {
      const after = (
        await client.query<{ event_seq: string; version: number }>(
          'SELECT event_seq,version FROM runs WHERE project_id=$1 AND id=$2',
          [projectId, runId],
        )
      ).rows[0];
      return {
        eventSeq: before.event_seq,
        version: before.version,
        status: before.status,
        phase: before.phase,
        terminationReason: before.termination_reason,
        valid:
          !!after &&
          after.event_seq === before.event_seq &&
          after.version === before.version,
        summaryRows: null,
        workerFailureUnresolved: null,
      };
    }
    const jobs = (
      await client.query<JobRow & { finished_at?: Date | string | null }>(
        'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2',
        [projectId, runId],
      )
    ).rows;
    const stageOf = (job: JobRow) =>
      String(job.result?.['stage'] ?? job.document.summary);
    const likelyFinalize =
      before.status === 'cancelling' ||
      before.termination_reason !== null ||
      before.phase === 'finalize' ||
      (before.phase === 'preflight' &&
        jobs.some(
          (job) => stageOf(job) === 'preflight' && job.status === 'succeeded',
        )) ||
      (before.phase === 'auth' &&
        jobs.some(
          (job) =>
            stageOf(job) === 'auth' &&
            ['interrupted', 'failed', 'cancelled'].includes(job.status),
        )) ||
      (before.phase === 'plan' &&
        jobs.some(
          (job) =>
            job.role === 'coordinator' &&
            stageOf(job) === 'plan' &&
            ['interrupted', 'failed', 'cancelled'].includes(job.status),
        ));
    if (!likelyFinalize) {
      const after = (
        await client.query<{ event_seq: string; version: number }>(
          'SELECT event_seq,version FROM runs WHERE project_id=$1 AND id=$2',
          [projectId, runId],
        )
      ).rows[0];
      return {
        eventSeq: before.event_seq,
        version: before.version,
        status: before.status,
        phase: before.phase,
        terminationReason: before.termination_reason,
        valid:
          !!after &&
          after.event_seq === before.event_seq &&
          after.version === before.version,
        summaryRows: null,
        workerFailureUnresolved: null,
      };
    }
    const run = await runDTO(client, projectId, runId);
    const workerFailureUnresolved =
      before.termination_reason === 'worker_failure' &&
      !TERMINAL.has(before.status) &&
      before.status !== 'cancelling'
        ? await this.hasUnresolvedWorkerFailure(client, run, jobs)
        : null;
    let summaryRows: FinalizeCaseRow[] | null = null;
    if (likelyFinalize)
      summaryRows = await this.finalCaseRows(client, projectId, runId);
    const after = (
      await client.query<{ event_seq: string; version: number }>(
        'SELECT event_seq,version FROM runs WHERE project_id=$1 AND id=$2',
        [projectId, runId],
      )
    ).rows[0];
    return {
      eventSeq: before.event_seq,
      version: before.version,
      status: before.status,
      phase: before.phase,
      terminationReason: before.termination_reason,
      valid:
        !!after &&
        after.event_seq === before.event_seq &&
        after.version === before.version,
      summaryRows,
      workerFailureUnresolved,
    };
  }
  async tick(projectId: string): Promise<void> {
    await this.leases.recoverExpired({
      projectId,
      workerId: 'coordinator-recovery',
    });
    const ids = await this.tx(async (client) => {
      // Project-wide maintenance must not hold run/event locks while the
      // per-run transactions acquire jobs.
      await client.query(
        "UPDATE model_requests m SET status='unknown',redacted_diagnostic=redacted_diagnostic||'{\"usageSource\":\"unknown\"}'::jsonb FROM budget_reservations b WHERE m.reservation_id=b.id AND m.project_id=$1 AND b.status='unknown' AND m.status='reserved'",
        [projectId],
      );
      // Finished runs keep no exclusive credential. finalize() releases its own
      // lock; this also frees locks left by runs that ended before that fix.
      await client.query(
        "UPDATE auth_profile_run_locks l SET status='released', released_at=clock_timestamp(), release_reason='run_finished' FROM runs r WHERE l.project_id=$1 AND r.project_id=l.project_id AND r.id=l.run_id AND l.status='held' AND r.status IN ('completed','cancelled','failed')",
        [projectId],
      );
      // Clear residual outage waits whose breaker already closed or whose run
      // is terminal before starting waits for currently open breakers.
      await reconcileStaleModelOutageWaits(client, projectId);
      // Ready model work an open breaker holds starts its run's outage wait,
      // which is bounded (RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS). One cheap
      // query while every breaker is closed.
      await startHeldModelOutageWaits(client, projectId);
      // Reconcile capacity left by a completed or requeued task. Stale
      // reservations must not permanently starve all control jobs.
      await client.query(
        "UPDATE budget_reservations b SET status='released',charged='{}' FROM jobs j WHERE b.project_id=$1 AND b.task_id=j.id AND b.kind='concurrency' AND b.status='reserved' AND j.status<>'running'",
        [projectId],
      );
      return (
        await client.query<{ id: string }>(
          `SELECT r.id FROM runs r WHERE r.project_id=$1 AND
            (r.status NOT IN ('completed','cancelled','failed') OR EXISTS (
              SELECT 1 FROM steps s JOIN action_intents a
                ON a.project_id=s.project_id AND a.run_id=s.run_id
               AND a.task_id=s.task_id AND a.id=s.action_id
              WHERE s.project_id=r.project_id AND s.run_id=r.id
                AND a.outcome='unknown' AND s.document->>'status'='running'))
            ORDER BY r.id`,
          [projectId],
        )
      ).rows;
    });
    for (const { id } of ids) {
      await this.tx(async (client) => {
        const finalizationPrefetch = await this.prefetchFinalization(
          client,
          projectId,
          id,
        );
        this.finalizationPrefetches.set(
          client,
          new Map([[id, finalizationPrefetch]]),
        );
        let jobs = (
          await client.query<JobRow>(
            'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 ORDER BY id FOR UPDATE SKIP LOCKED',
            [projectId, id],
          )
        ).rows;
        const locked = await client.query(
          'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE SKIP LOCKED',
          [projectId, id],
        );
        if (!locked.rowCount) return;
        // A snapshot can miss a new retry or a job held by a claimant. Never
        // wait for such a job under the run lock, or publish a partial stop.
        const missingJobs = () =>
          client.query(
            'SELECT 1 FROM jobs WHERE project_id=$1 AND run_id=$2 AND id <> ALL($3::uuid[]) LIMIT 1',
            [projectId, id, jobs.map((job) => job.id)],
          );
        if ((await missingJobs()).rowCount) {
          jobs = (
            await client.query<JobRow>(
              'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 ORDER BY id FOR UPDATE SKIP LOCKED',
              [projectId, id],
            )
          ).rows;
          if ((await missingJobs()).rowCount) return;
        }
        // Lease recovery marks the intent unknown. Reconcile its Step only
        // after jobs and run are locked, before allocating the event seq.
        const staleSteps = await client.query<{ document: unknown }>(
          `UPDATE steps s SET document=s.document||$3::jsonb
           FROM action_intents a WHERE a.project_id=s.project_id AND a.run_id=s.run_id
             AND a.task_id=s.task_id AND a.id=s.action_id
             AND s.project_id=$1 AND s.run_id=$2
             AND a.outcome='unknown' AND s.document->>'status'='running'
           RETURNING s.document`,
          [
            projectId,
            id,
            {
              status: 'unknown',
              summary: 'Worker interrupted; action will not be replayed',
              finishedAt: new Date().toISOString(),
            },
          ],
        );
        for (const { document } of staleSteps.rows)
          await appendEvent(client, projectId, id, 'step.recorded', document);
        let run = await runDTO(client, projectId, id);
        if (TERMINAL.has(run.status)) return;
        await this.pulse(client, projectId, id);
        run = await runDTO(client, projectId, id);
        run = await this.checkTimeBudget(client, run);
        const pending = (
          await client.query<{ document: InputRequest; expired: boolean }>(
            `SELECT i.document, ${pendingInputExpired} AS expired FROM input_requests i
             WHERE i.project_id=$1 AND i.run_id=$2 AND i.document->>'status'='pending' FOR UPDATE`,
            [projectId, id],
          )
        ).rows;
        for (const { document } of pending.filter((row) => row.expired)) {
          if (document.kind === 'one_time_code') {
            // OTP expiry belongs to the signing-in task. Close the private
            // challenge and its public request, but do not stop unrelated work.
            await expirePrivateOtpInput(client, projectId, id, document);
            continue;
          }
          const input = {
            ...document,
            status: 'expired',
            version: document.version + 1,
          };
          await client.query(
            'UPDATE input_requests SET document=$2,version=version+1 WHERE id=$1',
            [input.id, input],
          );
          await appendEvent(client, projectId, id, 'input.resolved', input);
          if (
            isRunStopping(run.terminationReason) &&
            run.terminationReason !== 'input_timeout'
          )
            continue; // An earlier stop already owns this job's cleanup.
          for (const j of jobs.filter(
            (j) => j.status === 'waiting' && j.result?.['inputId'] === input.id,
          )) {
            await this.interrupt(client, run, j, 'interrupted');
            j.status = 'interrupted';
          }
          if (
            ['awaiting_input', 'running'].includes(run.status) &&
            run.terminationReason !== 'input_timeout'
          )
            run = await this.change(
              client,
              run,
              'running',
              run.phase,
              'input_timeout',
            );
        }
        const cleanup = await this.cleanInterruptedReproductions(
          client,
          run,
          jobs,
        );
        if (run.status === 'cancelling') {
          for (const j of jobs.filter((j) =>
            ['queued', 'running', 'waiting'].includes(j.status),
          )) {
            await this.interrupt(client, run, j, 'cancelled');
          }
          // Cancel never admits attempt two, nor leaves a retryable Finding
          // looking live in a report that no subsequent tick can correct.
          const retry = await this.resumeReproductionRetries(
            client,
            run,
            jobs,
            cleanup.receipts,
            false,
          );
          if (!cleanup.pending && !retry.pending)
            await this.finalize(
              client,
              run,
              'user_cancel',
              'cancelled',
              finalizationPrefetch,
            );
          return;
        }
        const stopping = isRunStopping(run.terminationReason);
        const localStop = isLocalRecoveryStop(run.terminationReason);
        const unsettled = (j: JobRow) =>
          ['queued', 'running', 'waiting'].includes(j.status);
        if (stopping) {
          for (const j of jobs.filter(unsettled)) {
            if (localStop && isLocalRecovery(j)) continue;
            if (await this.inReproductionGrace(client, run, j)) continue;
            await this.interrupt(client, run, j, 'cancelled');
            j.status = 'cancelled';
          }
          run = await runDTO(client, projectId, id);
          if (run.terminationReason === 'input_timeout') {
            // The global stop closes other prompts too, after interrupt() has
            // already reconciled any OTP challenges they belong to.
            const remaining = await client.query<{ document: InputRequest }>(
              `UPDATE input_requests SET
                 document=document||jsonb_build_object('status','expired','version',version+1),
                 version=version+1
               WHERE project_id=$1 AND run_id=$2 AND document->>'status'='pending'
               RETURNING document`,
              [projectId, id],
            );
            for (const { document } of remaining.rows)
              await appendEvent(
                client,
                projectId,
                id,
                'input.resolved',
                document,
              );
          }
        }
        const budgetClosed =
          run.terminationReason === 'budget_limit' ||
          run.budgetUsed.activeSeconds >=
            run.effectiveConfig.budget.maxActiveSeconds;
        const recoveryOpen =
          localStop && (await localRecoveryOpen(client, projectId, id));
        if (localStop) {
          for (const j of jobs.filter(
            (job) => unsettled(job) && isLocalRecovery(job),
          )) {
            // Only an existing lease may finish when active time closes. A
            // queued job must be both within the wall-clock window and claimable.
            if (
              recoveryOpen &&
              (j.status === 'running' ||
                (j.status === 'queued' && !budgetClosed))
            )
              continue;
            await this.interrupt(client, run, j, 'cancelled');
            j.status = 'cancelled';
          }
        }
        const canQueueRecovery = !budgetClosed && (!stopping || recoveryOpen);
        // Match the source from the server's key (`recover:<sourceTaskId>`),
        // independent of both the context version and mutable result metadata.
        const recoveryPrefix = `${id}:executor:recover:`;
        const recoveredSources = new Set(
          jobs
            .filter(isLocalRecovery)
            .flatMap((job) =>
              job.unique_key?.startsWith(recoveryPrefix)
                ? job.unique_key.slice(recoveryPrefix.length).split(':', 1)
                : [],
            ),
        );
        const readOnlyRetriedSources = new Set(
          jobs.flatMap((job) =>
            typeof job.result?.['readOnlyRetryOf'] === 'string'
              ? [job.result['readOnlyRetryOf']]
              : [],
          ),
        );
        for (const j of jobs.filter(
          (j) =>
            j.status === 'interrupted' &&
            j.case_id &&
            j.role !== 'reproducer' &&
            canQueueRecovery &&
            !isLocalRecovery(j) &&
            !recoveredSources.has(j.id),
        )) {
          const previousRetryRoot = j.result?.['readOnlyRetryOf'];
          if (
            typeof previousRetryRoot !== 'string' &&
            readOnlyRetriedSources.has(j.id)
          )
            continue;
          const readonlyRetryRoot =
            typeof previousRetryRoot === 'string' ? previousRetryRoot : j.id;
          const intentResult = await client.query(
            `SELECT 1 FROM action_intents
             WHERE project_id=$1 AND run_id=$2 AND task_id=$3
               AND (business_write_kind IS NOT NULL
                 OR outcome IN ('pending','unknown')) LIMIT 1`,
            [projectId, run.id, j.id],
          );
          const hasUnsafeIntent = (intentResult.rowCount ?? 0) > 0;
          // A stopping run only settles what it has: a fresh execute would be
          // cancelled by the stop at once and leave the case without a verdict.
          if (
            !stopping &&
            j.role === 'executor' &&
            j.document.summary === 'execute' &&
            !hasUnsafeIntent &&
            !readOnlyRetriedSources.has(readonlyRetryRoot)
          ) {
            await this.enqueue(
              client,
              run,
              'executor',
              'execute',
              `readonly-retry:${j.id}`,
              j.case_id,
              j.document.attempt + 1,
              {
                previousTaskId: j.id,
                readOnlyRetryOf: readonlyRetryRoot,
              },
            );
            readOnlyRetriedSources.add(readonlyRetryRoot);
            continue;
          }
          const hasVerdict = (
            await client.query(
              'SELECT 1 FROM case_attempts a JOIN verdicts v ON v.project_id=a.project_id AND v.case_id=a.case_id AND v.attempt_id=a.id WHERE a.project_id=$1 AND a.run_id=$2 AND a.task_id=$3',
              [projectId, run.id, j.id],
            )
          ).rowCount;
          if (!hasVerdict) {
            await this.enqueue(
              client,
              run,
              'executor',
              'recover',
              j.id,
              j.case_id,
              j.document.attempt + 1,
              { previousTaskId: j.id },
            );
            if (
              !run.terminationReason &&
              j.result?.['interruptionReason'] !== 'user_input'
            )
              run = await this.change(
                client,
                run,
                'running',
                run.phase,
                'worker_failure',
              );
          }
        }
        if (!stopping) {
          for (const job of jobs) await this.resumeFinalizer(client, run, job);
        }
        let refreshed = (
          await client.query<JobRow>(
            'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2',
            [projectId, id],
          )
        ).rows;
        const active = refreshed.some((j) =>
          ['queued', 'running'].includes(j.status),
        );
        const inputPaused =
          !stopping &&
          !active &&
          refreshed.some((j) => j.status === 'waiting') &&
          pending.some((row) => !row.expired);
        if (inputPaused && run.status === 'running')
          run = await this.change(client, run, 'awaiting_input');
        const retry = await this.resumeReproductionRetries(
          client,
          run,
          refreshed,
          cleanup.receipts,
          !stopping && !inputPaused && run.status === 'running',
        );
        const deferReport = cleanup.pending || retry.pending;
        if (inputPaused) return;
        if (retry.created)
          refreshed = (
            await client.query<JobRow>(
              'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2',
              [projectId, id],
            )
          ).rows;
        if (
          !stopping &&
          ['explore', 'plan', 'execute', 'reproduce', 'finalize'].includes(
            run.phase,
          ) &&
          (await this.advanceWithReproductionGate(
            client,
            run,
            refreshed,
            deferReport,
          ))
        )
          return;
        // Use pre-retry activity for initial fallback dispatch. An attempt 2
        // admitted in an idle tick must not crowd out other Findings' scan.
        if (active) return;
        if (stopping && run.terminationReason) {
          if (!deferReport)
            await this.finalize(
              client,
              run,
              run.terminationReason,
              'completed',
              finalizationPrefetch,
            );
          return;
        }
        const succeeded = (stage: Stage) =>
          refreshed.some(
            (j) =>
              j.status === 'succeeded' &&
              (j.result?.['stage'] ?? j.document.summary) === stage,
          );
        if (
          run.phase === 'auth' &&
          !succeeded('auth') &&
          refreshed.some(
            (j) =>
              (j.result?.['stage'] ?? j.document.summary) === 'auth' &&
              ['interrupted', 'failed', 'cancelled'].includes(j.status),
          )
        ) {
          // Ambiguous authentication must not hang or be replayed with old
          // tokens after a Worker crash. A new run gets a new lease and scope.
          // (Sessions have no run-level auth job; their agents sign in.)
          await this.finalize(
            client,
            run,
            'setup_failure',
            'completed',
            finalizationPrefetch,
          );
          return;
        }
        if (
          run.phase === 'preflight' &&
          succeeded('preflight') &&
          run.executionMode === 'regression'
        ) {
          run = await this.startRegressionAfterPreflight(
            client,
            run,
            finalizationPrefetch,
          );
        } else if (run.phase === 'preflight' && succeeded('preflight')) {
          run = await this.startSmokeAfterPreflight(
            client,
            run,
            finalizationPrefetch,
          );
        } else if (run.phase === 'auth' && succeeded('auth')) {
          // finishAuth alone can mark the auth job successful after a real,
          // server-verified criterion and state capture. Normal job finish
          // explicitly refuses to forge this result.
          if (run.executionMode === 'regression') {
            run = await this.startApprovedRegression(client, run);
          } else {
            run = await this.startSmokeAfterAuth(client, run);
          }
        } else if (run.phase === 'explore' && succeeded('explore')) {
          run = await this.change(client, run, 'running', 'plan');
          await this.enqueue(client, run, 'coordinator', 'plan', 'plan', null);
        } else if (run.phase === 'plan' && succeeded('plan')) {
          const cases = (
            await client.query<{ document: CaseDefinition }>(
              'SELECT document FROM run_cases WHERE project_id=$1 AND run_id=$2 ORDER BY id',
              [projectId, id],
            )
          ).rows.map((row) => row.document);
          if (!cases.length) {
            const explorer = refreshed.find(
              (j) => j.role === 'explorer' && j.status === 'succeeded',
            );
            const pages = Array.isArray(explorer?.result?.['pages'])
              ? (explorer.result['pages'] as { url: string; depth: number }[])
              : [{ url: run.targetUrl, depth: 0 }];
            const urls = [
              ...new Set(
                pages
                  .filter(
                    (page) => page.depth <= run.effectiveConfig.budget.maxDepth,
                  )
                  .map((page) =>
                    displayUrl(
                      validateTarget(
                        page.url,
                        run.effectiveConfig.allowedOrigins,
                        this.protectedOrigins,
                      ).toString(),
                    ),
                  ),
              ),
            ].slice(
              0,
              Math.min(
                run.effectiveConfig.budget.maxPages,
                run.effectiveConfig.budget.maxCases,
              ),
            );
            for (const [index, url] of urls.entries()) {
              const c = smokeCase(run, url, index);
              await this.insertCase(client, c);
              cases.push(c);
            }
          }
          run = await this.change(client, run, 'running', 'execute');
          for (const c of cases.slice(0, run.effectiveConfig.budget.maxCases))
            await this.enqueue(
              client,
              run,
              'executor',
              'execute',
              `${c.id}:v${c.version}`,
              c.id,
              1,
              {
                entryUrl: c.outline[0]?.startsWith('Navigate ')
                  ? c.outline[0].slice(9)
                  : run.targetUrl,
              },
            );
        } else if (run.phase === 'execute' || run.phase === 'reproduce') {
          const created = await this.enqueueReproductions(
            client,
            run,
            refreshed,
          );
          if ((created || retry.created) && run.phase !== 'reproduce')
            await this.change(client, run, 'running', 'reproduce');
          else if (!created && !retry.created && !deferReport) {
            run = await this.change(client, run, 'running', 'finalize');
            await this.enqueue(
              client,
              run,
              'finalizer',
              'finalize',
              'report',
              null,
            );
          }
        } else if (
          run.phase === 'finalize' &&
          !deferReport &&
          succeeded('finalize')
        )
          await this.finalize(
            client,
            run,
            run.terminationReason ?? 'normal',
            'completed',
            finalizationPrefetch,
          );
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const retry = this.finalizationRetries.get(id);
        if (!retry) break;
        this.finalizationRetries.delete(id);
        await this.tx(async (client) => {
          const prefetch = await this.prefetchFinalization(
            client,
            projectId,
            id,
          );
          if (
            !prefetch.valid ||
            prefetch.status !== retry.expectedRunStatus ||
            prefetch.phase !== retry.expectedPhase ||
            prefetch.terminationReason !== retry.expectedTerminationReason ||
            (retry.status === 'completed' &&
              (prefetch.status === 'cancelling' ||
                TERMINAL.has(prefetch.status))) ||
            (retry.status === 'cancelled' && prefetch.status !== 'cancelling')
          )
            return;
          const run = await runDTO(client, projectId, id);
          await this.finalize(
            client,
            run,
            retry.reason,
            retry.status,
            prefetch,
          );
        });
      }
    }
  }
  async enqueueReproductions(
    client: PoolClient,
    run: Run,
    jobs: JobRow[],
    reviewedTaskIds?: readonly string[],
    retry?: RetryAdmission,
    pendingWriteFindingIds?: Set<string>,
  ): Promise<number> {
    const findings = (
      await client.query<{
        id: string;
        case_id: string;
        original_attempt_id: string;
        original_task_id: string;
        document: Finding;
      }>(
        "SELECT f.*,a.task_id AS original_task_id FROM findings f JOIN case_attempts a ON a.project_id=f.project_id AND a.run_id=f.run_id AND a.case_id=f.case_id AND a.id=f.original_attempt_id WHERE f.project_id=$1 AND f.run_id=$2 AND f.status='suspected' AND COALESCE(f.document->>'triageDisposition','open')<>'duplicate' AND f.document->>'duplicateOf' IS NULL AND a.finished_at IS NOT NULL ORDER BY f.id",
        [run.projectId, run.id],
      )
    ).rows;
    // Session managers review new reports before paying for reproduction.
    // Legacy/fallback runs omit this watermark and keep immediate dispatch.
    const reviewed = reviewedTaskIds ? new Set(reviewedTaskIds) : null;
    const candidates = findings.filter(
      (f) =>
        f.document.triageDisposition !== 'duplicate' &&
        !f.document.duplicateOf &&
        (!reviewed || reviewed.has(f.original_task_id)) &&
        (retry
          ? f.id === retry.findingId && f.case_id === retry.caseId
          : !jobs.some(
              (j) =>
                j.role === 'reproducer' &&
                (reproductionTarget(j) ?? j.result?.['findingId']) === f.id,
            )),
    );
    if (!candidates.length) return 0;
    // Attempt two starts the whole case again. Check the source task both
    // when probing and when consuming a receipt issued by an older scheduler.
    if (retry) {
      const writes = await client.query(
        `SELECT 1 FROM action_intents a
         WHERE a.project_id=$1 AND a.run_id=$2 AND a.task_id=$3
           AND a.auth_session_id IS NULL AND a.business_write_kind IS NOT NULL
           AND a.outcome='succeeded' LIMIT 1`,
        [run.projectId, run.id, retry.sourceTaskId],
      );
      if (writes.rows.length) return 0;
    }
    // This is a new reproduction decision, even when the run cannot write.
    // Only the owning case and exact Finding relations can defer admission.
    const holds = await readCaseWriteHolds(
      client,
      run,
      candidates.map((f) => f.case_id),
      'decision',
    );
    const findingHolds = await readFindingWriteHolds(
      client,
      run,
      candidates.map((f) => f.id),
      'decision',
    );
    const budget = (
      await client.query<{
        used: BudgetUsed;
        reserved: Counters;
        limits: BudgetLimits;
      }>('SELECT * FROM run_budgets WHERE run_id=$1 FOR UPDATE', [run.id])
    ).rows[0]!;
    if (retry && budget.used.activeSeconds >= budget.limits.maxActiveSeconds)
      return 0;
    const pending: string[] = [];
    let slots =
      budget.limits.maxReproductions -
      (budget.used.reproductions ?? 0) -
      (budget.reserved.reproductions ?? 0);
    let created = 0;
    for (const f of candidates) {
      // Only an otherwise fundable decision can be deferred. Checking
      // capacity neither reserves a retry nor prevents a clear sibling.
      if (slots <= 0) break;
      const own = holds.get(f.case_id.toLowerCase());
      const related = findingHolds.get(f.id.toLowerCase());
      if (own?.unknown || related?.unknown) {
        if (retry) retry.denied = 'unknown';
        continue;
      }
      if (
        retry?.deadlineMs !== undefined &&
        (await this.reproductionClock(client)) >= retry.deadlineMs
      ) {
        retry.denied = 'expired';
        break;
      }
      if (own?.pending || related?.pending) {
        pending.push(f.id);
        continue;
      }
      if (retry?.probe) return 1;
      budget.reserved = reserve(budget.limits, budget.used, budget.reserved, {
        reproductions: 1,
      });
      await client.query('UPDATE run_budgets SET reserved=$2 WHERE run_id=$1', [
        run.id,
        budget.reserved,
      ]);
      const jobId = await this.enqueue(
        client,
        run,
        'reproducer',
        'reproduce',
        f.id,
        f.case_id,
        retry ? 2 : 1,
        {
          findingId: f.id,
          entryUrl:
            (
              await client.query(
                "SELECT j.result->>'entryUrl' url FROM case_attempts a JOIN jobs j ON j.project_id=a.project_id AND j.run_id=a.run_id AND j.id=a.task_id WHERE a.id=$1 AND a.project_id=$2",
                [f.original_attempt_id, run.projectId],
              )
            ).rows[0]?.url ?? run.targetUrl,
        },
      );
      await client.query(
        "INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,kind,reserved,status) VALUES($1,$2,$3,$4,$5,'reproduction','{\"reproductions\":1}','reserved')",
        [randomUUID(), run.projectId, run.id, jobId, randomUUID()],
      );
      slots--;
      created++;
    }
    if (slots > 0) for (const id of pending) pendingWriteFindingIds?.add(id);
    return created;
  }
  private async reproductionFailureSummary(
    client: PoolClient,
    run: Run,
    job: JobRow,
    failure: { code: string; detail: string },
  ): Promise<string> {
    const lines: string[] = [];
    const findingId = reproductionTarget(job);
    // A later task can replace its result through the compatibility API.
    // Only the earlier server-assigned attempt for this case may contribute.
    if (job.document.attempt === 2 && findingId) {
      const first = (
        await client.query<JobRow>(
          'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 AND unique_key=$3 AND case_id=$4',
          [
            run.projectId,
            run.id,
            taskKey(
              run.id,
              'reproducer',
              `reproduce:${findingId}`,
              1,
              run.contextVersion,
            ),
            job.case_id,
          ],
        )
      ).rows[0];
      const prior = first?.result?.['failure'] as
        Partial<ReproductionFailure> | undefined;
      if (
        prior &&
        typeof prior.code === 'string' &&
        typeof prior.detail === 'string' &&
        !(first?.status === 'interrupted' && first.result_hash)
      ) {
        const safe = taskFailure(prior.code, prior.detail.split(':')[0]);
        lines.push(`复现尝试 1：${safe.code} — ${safe.detail}`);
      }
    }
    lines.push(
      `复现尝试 ${job.document.attempt}：${failure.code} — ${failure.detail}`,
    );
    return lines.join('\n');
  }
  private checkReproductionReportGate(client: PoolClient, run: Run): void {
    if (this.reproductionReportGates.get(client) === run.id)
      throw DEFER_REPRODUCTION_REPORT;
  }

  /**
   * Clears a worker_failure whose lost work has been made good (see
   * hasUnresolvedWorkerFailure). Called when a task result is accepted, the
   * only event that can complete a recovery; finalize applies the same rule,
   * so no tick has to poll it.
   */
  private async reconcileWorkerFailure(
    client: PoolClient,
    run: Run,
  ): Promise<Run> {
    if (
      run.terminationReason !== 'worker_failure' ||
      TERMINAL.has(run.status) ||
      run.status === 'cancelling'
    )
      return run;
    if (await this.hasUnresolvedWorkerFailure(client, run)) return run;
    return this.change(client, run, run.status, run.phase, null);
  }
  private async prefetchWorkerFailureDecision(
    client: PoolClient,
    projectId: string,
    runId: string,
  ): Promise<{
    run: Run;
    eventSeq: string;
    version: number;
    unresolved: boolean;
  } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = (
        await client.query<{
          event_seq: string;
          version: number;
          status: Run['status'];
          termination_reason: Run['terminationReason'];
        }>(
          'SELECT event_seq,version,status,termination_reason FROM runs WHERE project_id=$1 AND id=$2',
          [projectId, runId],
        )
      ).rows[0];
      if (
        !before ||
        before.termination_reason !== 'worker_failure' ||
        TERMINAL.has(before.status) ||
        before.status === 'cancelling'
      )
        return null;
      const run = await runDTO(client, projectId, runId);
      const unresolved = await this.hasUnresolvedWorkerFailure(client, run);
      const after = (
        await client.query<{ event_seq: string; version: number }>(
          'SELECT event_seq,version FROM runs WHERE project_id=$1 AND id=$2',
          [projectId, runId],
        )
      ).rows[0];
      if (
        after &&
        after.event_seq === before.event_seq &&
        after.version === before.version
      )
        return {
          run,
          eventSeq: before.event_seq,
          version: before.version,
          unresolved,
        };
    }
    return null;
  }
  private async reconcileWorkerFailureAfterFinish(
    scope: WorkerScope,
    proof: LeaseProof,
  ): Promise<void> {
    const snapshot = await this.tx(async (client) => {
      const task = (
        await client.query<{
          run_id: string;
          role: JobRow['role'];
          document: JobRow['document'];
        }>(
          `SELECT run_id,role,document FROM jobs
           WHERE project_id=$1 AND id=$2 AND worker_id=$3 AND fencing_token=$4`,
          [scope.projectId, proof.taskId, scope.workerId, proof.fencingToken],
        )
      ).rows[0];
      return task && !isLocalRecovery(task)
        ? this.prefetchWorkerFailureDecision(
            client,
            scope.projectId,
            task.run_id,
          )
        : null;
    });
    if (!snapshot || snapshot.unresolved) return;
    await this.tx(async (client) => {
      const locked = await client.query(
        'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE',
        [scope.projectId, snapshot.run.id],
      );
      if (!locked.rowCount) return;
      const current = (
        await client.query<{
          event_seq: string;
          version: number;
          status: Run['status'];
          termination_reason: Run['terminationReason'];
          context_version: number;
        }>(
          `SELECT event_seq,version,status,termination_reason,context_version
           FROM runs WHERE project_id=$1 AND id=$2`,
          [scope.projectId, snapshot.run.id],
        )
      ).rows[0];
      if (
        !current ||
        current.event_seq !== snapshot.eventSeq ||
        current.version !== snapshot.version ||
        current.status !== snapshot.run.status ||
        current.termination_reason !== 'worker_failure' ||
        current.context_version !== snapshot.run.contextVersion ||
        TERMINAL.has(current.status) ||
        current.status === 'cancelling'
      )
        return;
      await this.change(
        client,
        snapshot.run,
        snapshot.run.status,
        snapshot.run.phase,
        null,
      );
    });
  }
  /**
   * Whether a run's worker_failure still describes lost work. It is made good
   * only when every interrupted non-reproducer task (other than one stopped
   * for user input) was replaced. Read-only snapshots may be supplied by the
   * pre-lock reconciliation/finalization phase.
   */
  private async hasUnresolvedWorkerFailure(
    client: PoolClient,
    run: Run,
    prefetchedJobs?: (JobRow & { finished_at?: Date | string | null })[],
  ): Promise<boolean> {
    const allJobs =
      prefetchedJobs ??
      (
        await client.query<JobRow & { finished_at?: Date | string | null }>(
          'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2',
          [run.projectId, run.id],
        )
      ).rows;
    const pending = (j: JobRow) =>
      ['queued', 'running', 'waiting'].includes(j.status);
    const interrupted = allJobs.filter(
      (j) =>
        j.role !== 'reproducer' &&
        j.result?.['interruptionReason'] !== 'user_input' &&
        (j.status === 'interrupted' ||
          (['coordinator', 'finalizer'].includes(j.role) &&
            ['failed', 'cancelled'].includes(j.status))),
    );
    if (!interrupted.length) return true;
    if (allJobs.some((j) => isLocalRecovery(j) && pending(j))) return true;

    const jobAttempt = (j: JobRow) => j.document.attempt ?? 1;
    const jobContext = (j: JobRow) => {
      if (typeof j.unique_key !== 'string') return run.contextVersion;
      const matched = /:v(\d+):\d+$/u.exec(j.unique_key)?.[1];
      return matched !== undefined ? Number(matched) : run.contextVersion;
    };
    const stageOf = (j: JobRow) =>
      String(j.result?.['stage'] ?? j.document.summary);
    const finishedMs = (j: (typeof allJobs)[number]) =>
      j.finished_at ? new Date(j.finished_at).getTime() : NaN;
    const finishedAfter = (
      later: (typeof allJobs)[number],
      earlier: (typeof allJobs)[number],
    ) => {
      const a = finishedMs(earlier);
      const b = finishedMs(later);
      return Number.isFinite(a) && Number.isFinite(b)
        ? b >= a
        : jobContext(later) > jobContext(earlier) ||
            jobAttempt(later) > jobAttempt(earlier);
    };
    const entryUrl = (j: JobRow) =>
      typeof j.result?.['entryUrl'] === 'string' ? j.result['entryUrl'] : null;
    const succeededExplorer = (o: JobRow) =>
      o.role === 'explorer' &&
      stageOf(o) === 'explore' &&
      o.status === 'succeeded';

    const interruptedCaseIds = new Set<string>();
    const unresolvedExplorers: typeof allJobs = [];
    for (const j of interrupted) {
      if (j.case_id) {
        if (j.role === 'executor') interruptedCaseIds.add(j.case_id);
        continue;
      }
      const stage = stageOf(j);
      if (stage === 'auth' || stage === 'preflight') {
        if (
          !allJobs.some((o) => stageOf(o) === stage && o.status === 'succeeded')
        )
          return true;
        continue;
      }
      if (j.role === 'finalizer') {
        const latestFinalizer = allJobs
          .filter((o) => o.role === 'finalizer')
          .sort(
            (a, b) =>
              jobContext(b) - jobContext(a) || jobAttempt(b) - jobAttempt(a),
          )[0];
        if (latestFinalizer?.status !== 'succeeded') return true;
        continue;
      }
      if (j.role === 'coordinator') {
        const round = Number(j.result?.['sessionRound']);
        const sessionRound = Number.isInteger(round) && round > 0;
        if (
          !allJobs.some(
            (o) =>
              o.role === 'coordinator' &&
              stageOf(o) === 'plan' &&
              jobContext(o) >= jobContext(j) &&
              (!sessionRound || Number(o.result?.['sessionRound']) >= round) &&
              o.status === 'succeeded',
          )
        )
          return true;
        continue;
      }
      if (j.role === 'explorer' && stage === 'explore') {
        const url = entryUrl(j);
        const reExplored =
          url !== null &&
          allJobs.some(
            (o) =>
              o.id !== j.id &&
              succeededExplorer(o) &&
              entryUrl(o) === url &&
              finishedAfter(o, j),
          );
        if (!reExplored) unresolvedExplorers.push(j);
        continue;
      }
      return true;
    }
    for (const caseId of interruptedCaseIds)
      if (
        allJobs.some(
          (o) => o.case_id === caseId && o.role === 'executor' && pending(o),
        )
      )
        return true;
    if (
      unresolvedExplorers.length > 0 &&
      allJobs.some((o) => o.role === 'explorer' && pending(o))
    )
      return true;

    const unknownWrite = await client.query(
      `SELECT 1 FROM action_intents a JOIN jobs j
         ON j.project_id=a.project_id AND j.run_id=a.run_id AND j.id=a.task_id
        WHERE a.project_id=$1 AND a.run_id=$2
          AND j.status='interrupted'
          AND COALESCE(j.result->>'interruptionReason','')<>'user_input'
          AND a.auth_session_id IS NULL
          AND a.business_write_kind IS NOT NULL
          AND a.outcome IN ('unknown','pending')
        LIMIT 1`,
      [run.projectId, run.id],
    );
    if ((unknownWrite.rowCount ?? unknownWrite.rows.length) > 0) return true;

    if (interruptedCaseIds.size > 0) {
      // The view already lets a newer attempt without a valid verdict
      // supersede an older one, so a missing row means "no result yet".
      const verdicts = (
        await client.query<{
          case_id: string;
          verdict_id: string | null;
          reason_code: string | null;
          source_role: string | null;
          source_stage: string | null;
        }>(
          `SELECT c.id AS case_id,v.id AS verdict_id,
                  v.document->>'reasonCode' AS reason_code,
                  v.source_role,
                  v.source_stage
             FROM run_cases c
             LEFT JOIN LATERAL (
               SELECT verdict.id,verdict.document,
                      latest.role AS source_role,
                      latest.source_stage
                 FROM (
                   SELECT a.id AS attempt_id,j.role,
                          j.document->>'summary' AS source_stage
                     FROM case_attempts a
                     JOIN jobs j ON j.project_id=a.project_id AND j.id=a.task_id
                    WHERE a.project_id=c.project_id AND a.run_id=c.run_id
                      AND a.case_id=c.id AND j.role<>'reproducer'
                    ORDER BY a.attempt_number DESC LIMIT 1
                 ) latest
                 JOIN verdicts verdict ON verdict.project_id=c.project_id
                   AND verdict.case_id=c.id
                   AND verdict.attempt_id=latest.attempt_id AND verdict.valid
                WHERE NOT EXISTS (
                  SELECT 1 FROM verdict_invalidations i
                   WHERE i.project_id=verdict.project_id
                     AND i.verdict_id=verdict.id
                )
             ) v ON TRUE
            WHERE c.project_id=$1 AND c.run_id=$2 AND c.id=ANY($3::uuid[])`,
          [run.projectId, run.id, [...interruptedCaseIds]],
        )
      ).rows;
      if (
        verdicts.length !== interruptedCaseIds.size ||
        verdicts.some(
          (v) =>
            !v.verdict_id ||
            v.reason_code === 'WORKER_INTERRUPTED' ||
            v.source_role !== 'executor' ||
            v.source_stage === 'recover',
        )
      )
        return true;
    }

    if (unresolvedExplorers.length > 0) {
      const session = await this.sessions.read(client, run);
      const explorerRound = (j: JobRow) => {
        const fromKey =
          typeof j.unique_key === 'string'
            ? /:explorer:(?:explore:)?session:(\d+):/u.exec(j.unique_key)?.[1]
            : undefined;
        if (fromKey !== undefined) return Number(fromKey);
        const fromResult = Number(j.result?.['sessionRound']);
        return Number.isInteger(fromResult) && fromResult > 0 ? fromResult : 0;
      };
      for (const exp of unresolvedExplorers) {
        if (!session) {
          if (
            !allJobs.some(
              (o) =>
                o.id !== exp.id &&
                succeededExplorer(o) &&
                finishedAfter(o, exp),
            )
          )
            return true;
          continue;
        }
        // The session made successful progress after the lost exploration: a
        // later planning round reviewed it and succeeded, and work dispatched
        // after it succeeded. A review alone is not enough: a run whose only
        // exploration crashed has not shown that its entry is unreachable, so
        // it must not fall through to setup_failure.
        const round = explorerRound(exp);
        const later = (o: (typeof allJobs)[number], laterRound: number) =>
          round > 0 ? laterRound > round : finishedAfter(o, exp);
        if (!(session.reviewedTaskIds ?? []).includes(exp.id)) return true;
        const plannerContinued = allJobs.some(
          (o) =>
            o.role === 'coordinator' &&
            stageOf(o) === 'plan' &&
            o.status === 'succeeded' &&
            later(o, Number(o.result?.['sessionRound'])),
        );
        const childContinued = allJobs.some(
          (o) =>
            o.status === 'succeeded' &&
            ((succeededExplorer(o) && later(o, explorerRound(o))) ||
              (o.role === 'executor' &&
                !isLocalRecovery(o) &&
                !!o.case_id &&
                session.history.some(
                  (h) => h.caseIds.includes(o.case_id!) && later(o, h.round),
                ))),
        );
        if (!plannerContinued || !childContinued) return true;
      }
    }

    return false;
  }

  private async advanceWithReproductionGate(
    client: PoolClient,
    run: Run,
    jobs: JobRow[],
    deferReport: boolean,
    deferFinalization = false,
  ): Promise<boolean> {
    if (!deferReport && !deferFinalization)
      return this.sessions.advance(client, run, jobs);
    // The finish transaction already holds jobs/run. Defer only the terminal
    // finalizer decision to tick's pre-lock snapshot instead of running the
    // large verdict/recovery reads while this transaction owns the run lock.
    const previousGate = this.reproductionReportGates.get(client);
    this.reproductionReportGates.set(client, run.id);
    try {
      return await this.sessions.advance(client, run, jobs);
    } catch (error) {
      if (error !== DEFER_REPRODUCTION_REPORT) throw error;
      return true;
    } finally {
      if (previousGate) this.reproductionReportGates.set(client, previousGate);
      else this.reproductionReportGates.delete(client);
    }
  }

  private async reproductionClock(client: PoolClient): Promise<number> {
    return (
      await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')
    ).rows[0]!.now.getTime();
  }

  // The source job is immutable once terminal (including lease-reaped jobs).
  // This private, append-only receipt does not expand the public Task event.
  private async recordReproductionReceipt(
    client: PoolClient,
    run: Run,
    job: JobRow,
    receipt: Omit<ReproductionReceipt, 'taskId' | 'fence'>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at)
       VALUES($1,actor_id(),'reproduction.scheduling',$2,'ok',$3,clock_timestamp())`,
      [
        run.projectId,
        run.id,
        { taskId: job.id, fence: String(job.fencing_token), ...receipt },
      ],
    );
  }

  private async reproductionReceipts(
    client: PoolClient,
    run: Run,
    jobs: readonly JobRow[],
  ): Promise<Map<string, ReproductionReceipt>> {
    const sources = new Map(
      jobs
        .filter(
          (j) =>
            (j.status === 'interrupted' ||
              (j.status === 'succeeded' && j.result?.['failure'])) &&
            reproductionTarget(j),
        )
        .map((j) => [j.id, j]),
    );
    const receipts = new Map<string, ReproductionReceipt>();
    if (!sources.size) return receipts;
    const entries = await client.query<{
      redacted_summary: ReproductionReceipt;
    }>(
      `SELECT redacted_summary FROM audit_log
       WHERE project_id=$1 AND object_id=$2 AND action='reproduction.scheduling'`,
      [run.projectId, run.id],
    );
    for (const { redacted_summary: entry } of entries.rows) {
      const source = sources.get(entry.taskId);
      if (!source || entry.fence !== String(source.fencing_token)) continue;
      const before = receipts.get(entry.taskId);
      const receipt = { ...before, ...entry };
      // A second receipt records the first pending observation of a ready
      // source. Do not depend on audit order or reset an existing deadline.
      const deadline = Math.min(
        before?.retry?.deadlineMs ?? Infinity,
        entry.retry?.deadlineMs ?? Infinity,
      );
      if (Number.isFinite(deadline)) receipt.retry = { deadlineMs: deadline };
      receipts.set(entry.taskId, receipt);
    }
    return receipts;
  }

  private reproductionRetryOpen(
    job: JobRow,
    jobs: readonly JobRow[],
    receipt: ReproductionReceipt | undefined,
  ): receipt is ReproductionReceipt & { retry: ReproductionRetry } {
    return (
      !!receipt?.retry &&
      !receipt.closed &&
      !hasReproductionSuccessor(job, jobs)
    );
  }

  private reproductionRetryAdmission(
    run: Run,
    job: JobRow,
    failure: ReproductionFailure,
    resuming = false,
  ): RetryAdmission | undefined {
    const findingId = reproductionTarget(job);
    if (
      !findingId ||
      !job.case_id ||
      job.project_id !== run.projectId ||
      job.run_id !== run.id ||
      job.document.attempt !== 1 ||
      job.unique_key !==
        taskKey(
          run.id,
          'reproducer',
          `reproduce:${findingId}`,
          1,
          run.contextVersion,
        ) ||
      !['running', 'awaiting_input'].includes(run.status) ||
      (resuming
        ? isRunStopping(run.terminationReason) ||
          run.terminationReason === 'user_cancel'
        : !!run.terminationReason) ||
      run.budgetUsed.activeSeconds >=
        run.effectiveConfig.budget.maxActiveSeconds ||
      !['execute', 'reproduce'].includes(run.phase) ||
      graceEligibleRun(run) ||
      !TRANSIENT_REPRODUCTION_FAILURES.has(failure.code) ||
      failure.detail.startsWith('refused:') ||
      failure.detail.startsWith('partial_output:') ||
      job.status === 'waiting' ||
      job.result?.['interruptionReason'] === 'user_input'
    )
      return undefined;
    return { sourceTaskId: job.id, findingId, caseId: job.case_id };
  }

  private async prepareReproductionRetry(
    client: PoolClient,
    run: Run,
    job: JobRow,
    failure: ReproductionFailure,
  ): Promise<ReproductionRetry | undefined> {
    if (!this.reproductionRetryAdmission(run, job, failure)) return undefined;
    await this.pulse(client, run.projectId, run.id);
    const current = await runDTO(client, run.projectId, run.id);
    const admission = this.reproductionRetryAdmission(current, job, failure);
    if (!admission) return undefined;
    const jobs = (
      await client.query<JobRow>(
        'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2',
        [run.projectId, run.id],
      )
    ).rows;
    if (hasReproductionSuccessor(job, jobs)) return undefined;
    const pending = new Set<string>();
    const eligible = await this.enqueueReproductions(
      client,
      current,
      jobs,
      undefined,
      { ...admission, probe: true },
      pending,
    );
    if (pending.size)
      return {
        deadlineMs: (await this.reproductionClock(client)) + WRITE_HOLD_WAIT_MS,
      };
    return eligible ? {} : undefined;
  }

  /** undefined means the still-current Finding was skipped because triage
   * owns its row; null means there is no applicable Finding to update. */
  private async lockReproductionFinding(
    client: PoolClient,
    run: Run,
    job: JobRow,
    skipLocked: boolean,
  ): Promise<ReproductionFinding | null | undefined> {
    const args = [run.projectId, run.id, reproductionTarget(job), job.case_id];
    const target = `FROM findings WHERE project_id=$1 AND run_id=$2 AND id=$3 AND case_id=$4
      AND status='suspected' AND COALESCE(document->>'triageDisposition','open')<>'duplicate' AND document->>'duplicateOf' IS NULL`;
    const row = (
      await client.query<ReproductionFinding>(
        `SELECT id,document ${target} FOR UPDATE${skipLocked ? ' SKIP LOCKED' : ''}`,
        args,
      )
    ).rows[0];
    if (row) return row;
    if (skipLocked && (await client.query(`SELECT 1 ${target}`, args)).rowCount)
      return undefined;
    return null;
  }

  private async cleanInterruptedReproductions(
    client: PoolClient,
    run: Run,
    jobs: JobRow[],
  ) {
    let receipts = await this.reproductionReceipts(client, run, jobs);
    let cleaned = false;
    let pending = false;
    for (const job of jobs) {
      const findingId = reproductionTarget(job);
      if (
        job.status !== 'interrupted' ||
        !findingId ||
        receipts.get(job.id)?.cleaned
      )
        continue;
      // A successor owns the Finding, but does not prove cleanup of this
      // task. Never wait for triage while holding the Run during a tick.
      const finding = hasReproductionSuccessor(job, jobs)
        ? null
        : await this.lockReproductionFinding(client, run, job, true);
      if (finding === undefined) {
        pending = true;
        continue;
      }
      // Before receipts, a blocked Finding plus the source's settled attempt
      // and interruption event were left by interrupt(). The compatibility
      // complete route's event alone cannot attest cleanup (it has a hash).
      if (
        !finding &&
        job.result_hash === null &&
        (
          await client.query(
            `SELECT 1 FROM findings f JOIN case_attempts a
             ON a.project_id=f.project_id AND a.run_id=f.run_id AND a.case_id=f.case_id
           WHERE f.project_id=$1 AND f.run_id=$2 AND f.id=$3 AND f.case_id=$4 AND f.status='blocked'
             AND a.task_id=$5 AND a.status='interrupted' AND a.finished_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM run_events e
               WHERE e.project_id=f.project_id AND e.run_id=f.run_id AND e.type='task.updated'
                 AND e.payload->>'id'=a.task_id::text AND e.payload->>'status'='interrupted')
           LIMIT 1`,
            [run.projectId, run.id, findingId, job.case_id, job.id],
          )
        ).rowCount
      )
        continue;
      await this.interrupt(client, run, job, 'interrupted', finding);
      cleaned = true;
    }
    if (cleaned) receipts = await this.reproductionReceipts(client, run, jobs);
    return { receipts, pending };
  }

  private async resumeReproductionRetries(
    client: PoolClient,
    run: Run,
    jobs: JobRow[],
    receipts: Map<string, ReproductionReceipt>,
    canDispatch: boolean,
  ): Promise<{ created: number; pending: boolean }> {
    let created = 0;
    let pending = false;
    for (const job of jobs) {
      const receipt = receipts.get(job.id);
      if (!this.reproductionRetryOpen(job, jobs, receipt)) continue;
      const findingId = reproductionTarget(job);
      // The context-qualified key owns eligibility, not a legacy result or a
      // new challenge. Do not overwrite the Finding from an obsolete context.
      if (
        job.unique_key !==
        taskKey(
          run.id,
          'reproducer',
          `reproduce:${findingId}`,
          1,
          run.contextVersion,
        )
      ) {
        await this.recordReproductionReceipt(client, run, job, {
          closed: true,
        });
        continue;
      }
      const failure = job.result?.['failure'] as
        ReproductionFailure | undefined;
      // This exact source already passed first admission. A non-stopping
      // worker failure recorded by a sibling is not a new retry refusal.
      const admission =
        failure && this.reproductionRetryAdmission(run, job, failure, true);
      const row = await this.lockReproductionFinding(client, run, job, true);
      if (row === undefined) {
        pending = true;
        continue;
      }
      if (row && admission) {
        if (receipt.retry.deadlineMs !== undefined)
          admission.deadlineMs = receipt.retry.deadlineMs;
        // Input pauses may age or abandon the wait, but never consume it
        // by dispatching before the existing tick gate has opened.
        if (!canDispatch) admission.probe = true;
        const held = new Set<string>();
        const count = await this.enqueueReproductions(
          client,
          run,
          jobs,
          undefined,
          admission,
          held,
        );
        if (count) {
          if (canDispatch) created += count;
          else pending = true;
          continue;
        }
        if (held.size) {
          if (receipt.retry.deadlineMs === undefined)
            await this.recordReproductionReceipt(client, run, job, {
              retry: {
                deadlineMs:
                  (await this.reproductionClock(client)) + WRITE_HOLD_WAIT_MS,
              },
            });
          pending = true;
          continue;
        }
      }
      if (row && failure) {
        const note =
          admission?.denied === 'unknown'
            ? taskFailure('ACTION_OUTCOME_UNKNOWN').detail
            : admission?.denied === 'expired'
              ? taskFailure('ACTION_WRITE_PENDING').detail
              : '未满足复现重试条件，本次没有新的复现结论。';
        await this.blockReproduction(client, run, job, row, failure, note);
      }
      await this.recordReproductionReceipt(client, run, job, { closed: true });
    }
    return { created, pending };
  }

  private async blockReproduction(
    client: PoolClient,
    run: Run,
    job: JobRow,
    row: ReproductionFinding,
    failure: ReproductionFailure,
    note?: string,
  ): Promise<void> {
    const summary = await this.reproductionFailureSummary(
      client,
      run,
      job,
      failure,
    );
    const detail = safeWriteText(
      [summary, note].filter(Boolean).join('\n'),
      1000,
    );
    const actual = [...row.document.actual]
      .slice(0, 3999 - [...detail].length)
      .join('');
    const finding = parseContract('Finding', {
      ...row.document,
      status: 'blocked',
      actual: `${actual}\n${detail}`,
      version: row.document.version + 1,
    });
    await client.query(
      `UPDATE findings SET status='blocked',version=version+1,document=$2 WHERE id=$1`,
      [row.id, finding],
    );
    await appendEvent(
      client,
      run.projectId,
      run.id,
      'finding.updated',
      finding,
    );
  }
  async interrupt(
    client: PoolClient,
    run: Run,
    job: JobRow,
    status: 'cancelled' | 'interrupted',
    lockedFinding?: ReproductionFinding | null,
  ): Promise<void> {
    if (
      job.role === 'reproducer' &&
      !['interrupted', 'cancelled'].includes(job.status)
    ) {
      const failure =
        (job.result?.['failure'] as
          { code: string; detail: string } | undefined) ??
        taskFailure(
          status === 'interrupted' ? 'TASK_INTERRUPTED' : 'CANCELLED',
        );
      job.result = { ...job.result, failure };
      await client.query(
        'UPDATE jobs SET result=result||$2::jsonb WHERE id=$1',
        [job.id, { failure }],
      );
    }
    await client.query(
      `UPDATE auth_otp_challenges SET status='expired',
       ciphertext=NULL,nonce=NULL,auth_tag=NULL,key_version=NULL
       WHERE project_id=$1 AND task_id=$2 AND status IN ('pending','submitted')`,
      [run.projectId, job.id],
    );
    await reconcileExpiredOtpInputs(client, run.projectId, run.id, job.id);
    await client.query(
      "UPDATE action_intents SET outcome='unknown', execution_state='completed' WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND outcome='pending'",
      [run.projectId, run.id, job.id],
    );
    await client.query(
      "UPDATE auth_execution_sessions SET status='ended', ended_at=clock_timestamp(), end_reason='interrupted' WHERE project_id=$1 AND task_id=$2 AND status IN ('allocated','active')",
      [run.projectId, job.id],
    );
    // Reproduction only ever owns its task's private sign-in session.
    // Leave a sibling's initializing lock alone, including on reaper cleanup.
    if (job.role !== 'reproducer')
      await client.query(
        "UPDATE auth_profile_run_locks SET status='released', released_at=clock_timestamp(), release_reason='interrupted' WHERE project_id=$1 AND run_id=$2 AND phase='initializing' AND status='held'",
        [run.projectId, run.id],
      );
    await this.authExecution.endTaskSignIn(
      client,
      run.projectId,
      job.id,
      'interrupted',
    );
    const uncertainSteps = (
      await client.query(
        "UPDATE steps s SET document=s.document||$3::jsonb FROM action_intents i WHERE s.project_id=$1 AND s.run_id=$4 AND s.task_id=$2 AND i.project_id=s.project_id AND i.run_id=s.run_id AND i.task_id=s.task_id AND s.action_id=i.id AND i.outcome='unknown' AND s.document->>'status'='running' RETURNING s.document",
        [
          run.projectId,
          job.id,
          JSON.stringify({
            status: 'unknown',
            finishedAt: new Date().toISOString(),
            summary: 'Action outcome unknown after interruption',
          }),
          run.id,
        ],
      )
    ).rows;
    for (const row of uncertainSteps)
      await appendEvent(
        client,
        run.projectId,
        run.id,
        'step.recorded',
        parseContract('Step', row.document),
      );
    await client.query(
      "UPDATE case_attempts SET status=$4,finished_at=clock_timestamp() WHERE project_id=$1 AND run_id=$2 AND case_id=$5 AND task_id=$3 AND status='running'",
      [run.projectId, run.id, job.id, status, job.case_id],
    );
    const pending = (
      await client.query(
        "SELECT * FROM budget_reservations WHERE project_id=$1 AND task_id=$2 AND status='reserved' FOR UPDATE",
        [run.projectId, job.id],
      )
    ).rows;
    for (const reservation of pending) {
      if (reservation.kind === 'concurrency') {
        await this.releaseSlots(client, run.projectId, job.id);
        continue;
      }
      const budget = (
        await client.query(
          'SELECT * FROM run_budgets WHERE run_id=$1 FOR UPDATE',
          [run.id],
        )
      ).rows[0];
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
      await client.query(
        "UPDATE budget_reservations SET status='unknown',charged=reserved WHERE id=$1",
        [reservation.id],
      );
    }
    if (!['interrupted', 'cancelled'].includes(job.status)) {
      await client.query(
        'UPDATE jobs SET status=$2, lease_until=NULL, finished_at=clock_timestamp() WHERE id=$1',
        [job.id, status],
      );
    }
    await client.query(
      job.role === 'reproducer'
        ? 'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND released_at IS NULL'
        : 'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1',
      [job.id],
    );
    // A compatibility complete may submit arbitrary result JSON and even
    // emit the generic terminal event. A real reaper has no submitted hash,
    // clears the worker/lease, and records the server's LEASE_EXPIRED cause.
    const findingId = reproductionTarget(job);
    let retry: ReproductionRetry | undefined;
    if (findingId) {
      const recorded = job.result?.['failure'] as
        ReproductionFailure | undefined;
      const trusted =
        job.status !== 'interrupted' ||
        (!job.result_hash &&
          job.worker_id === null &&
          job.lease_until === null &&
          recorded?.code === 'LEASE_EXPIRED');
      const failure =
        (trusted ? recorded : undefined) ??
        taskFailure(
          status === 'interrupted' ? 'TASK_INTERRUPTED' : 'CANCELLED',
        );
      if (status === 'interrupted' && trusted && lockedFinding !== null)
        retry = await this.prepareReproductionRetry(client, run, job, failure);
      if (!retry) {
        let row = lockedFinding;
        if (row === undefined) {
          const jobs = (
            await client.query<JobRow>(
              'SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2',
              [run.projectId, run.id],
            )
          ).rows;
          if (!hasReproductionSuccessor(job, jobs))
            row = await this.lockReproductionFinding(client, run, job, false);
        }
        if (row) await this.blockReproduction(client, run, job, row, failure);
      }
    }
    await client.query(
      "UPDATE model_requests SET status='unknown',redacted_diagnostic=redacted_diagnostic||'{\"usageSource\":\"unknown\"}'::jsonb WHERE project_id=$1 AND task_id=$2 AND status='reserved'",
      [run.projectId, job.id],
    );
    await this.pulse(client, run.projectId, run.id);
    // A legacy terminal event can avoid a repeat notification, but only
    // after the actual cleanup above. It never counts as a receipt.
    if (
      !findingId ||
      job.status !== 'interrupted' ||
      !(
        await client.query(
          `SELECT 1 FROM run_events WHERE project_id=$1 AND run_id=$2 AND type='task.updated'
         AND payload->>'id'=$3 AND payload->>'status'='interrupted' LIMIT 1`,
          [run.projectId, run.id, job.id],
        )
      ).rowCount
    )
      await appendEvent(client, run.projectId, run.id, 'task.updated', {
        ...job.document,
        status,
      });
    if (findingId && status === 'interrupted')
      await this.recordReproductionReceipt(client, run, job, {
        cleaned: true,
        ...(retry ? { retry } : {}),
      });
  }
  async stopTask(
    scope: WorkerScope,
    proof: LeaseProof,
    reason: NonNullable<Run['terminationReason']>,
    failure?: { code: string; outcome?: string },
  ): Promise<void> {
    await this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof, true);
      if (run.status === 'cancelling' || TERMINAL.has(run.status)) return;
      let current =
        reason === 'budget_limit' && job.role !== 'reproducer'
          ? await this.checkTimeBudget(client, run)
          : run;
      if (job.role === 'reproducer') {
        job.result = {
          ...job.result,
          failure: taskFailure(
            failure?.code ??
              (reason === 'budget_limit'
                ? 'BUDGET_EXCEEDED'
                : reason === 'model_failure'
                  ? 'MODEL_FAILURE'
                  : reason === 'worker_failure'
                    ? 'TASK_INTERRUPTED'
                    : 'SETUP_FAILURE'),
            failure?.outcome,
          ),
        };
      }
      await this.interrupt(client, current, job, 'interrupted');
      // A late worker stop must not replace the established stop reason or
      // restart its recovery window.
      if (isRunStopping(current.terminationReason)) return;
      if (current.terminationReason === 'worker_failure')
        current = { ...current, terminationReason: null };
      if (
        job.role === 'reproducer' &&
        !current.terminationReason &&
        ['worker_failure', 'model_failure'].includes(reason)
      )
        return;
      // Provider/network failures retry coordinator planning and finalization;
      // deterministic gateway/validation failures remain terminal. The gateway
      // maps transport errors to SERVICE_UNAVAILABLE, so only these trusted
      // reason codes are eligible and no model text enters diagnostics.
      const stage =
        job.role === 'coordinator' && job.result?.['stage'] === 'plan'
          ? 'plan'
          : job.role === 'finalizer' && job.result?.['stage'] === 'finalize'
            ? 'finalize'
            : null;
      const round = Number(job.result?.['sessionRound']);
      const taskContextVersion = /:v(\d+):\d+$/u.exec(job.unique_key)?.[1];
      const retryContextValid =
        taskContextVersion !== undefined &&
        Number(taskContextVersion) === current.contextVersion;
      const reasonCode = failure?.code ?? '';
      const roundValid = stage !== 'plan' || Number.isSafeInteger(round);
      if (
        stage &&
        roundValid &&
        reason === 'model_failure' &&
        TRANSIENT_CONTROL_FAILURES.has(reasonCode) &&
        failure?.outcome !== 'partial_output' &&
        current.status === 'running' &&
        current.terminationReason === null &&
        retryContextValid
      ) {
        const counted = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM jobs
           WHERE project_id=$1 AND run_id=$2 AND role=$3
             AND result->>'stage'=$4
             AND split_part(unique_key, ':', array_length(string_to_array(unique_key, ':'), 1)-1) = ('v' || $5::text)
             AND ($6::text IS NULL OR result->>'sessionRound'=$6)`,
          [
            current.projectId,
            current.id,
            job.role,
            stage,
            current.contextVersion,
            stage === 'plan' ? String(round) : null,
          ],
        );
        const attempts = counted.rows[0]?.n ?? job.document.attempt ?? 1;
        if (attempts < CONTROL_TASK_ATTEMPT_LIMIT) {
          const retryAttempt = attempts + 1;
          const delaySeconds =
            CONTROL_TASK_RETRY_DELAYS_SECONDS[attempts - 1] ?? 0;
          const target =
            stage === 'plan'
              ? `session:${round}:retry:${attempts}`
              : `session-report:retry:${attempts}`;
          const retryId = await this.enqueue(
            client,
            current,
            job.role,
            stage,
            target,
            null,
            retryAttempt,
            {
              ...(stage === 'plan' ? { sessionRound: round } : {}),
              controlRetry: {
                failedTaskId: job.id,
                failedAttempt: attempts,
                retryAttempt,
                maxAttempts: CONTROL_TASK_ATTEMPT_LIMIT,
                reasonCode,
                delaySeconds,
              },
            },
          );
          await client.query(
            `UPDATE jobs SET available_at=clock_timestamp() + make_interval(secs => $3)
             WHERE project_id=$1 AND id=$2 AND status='queued'`,
            [current.projectId, retryId, delaySeconds],
          );
          await client.query(
            `INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at)
             VALUES($1,actor_id(),'control.retry.scheduled',$2,'ok',$3,clock_timestamp())`,
            [
              current.projectId,
              current.id,
              {
                taskId: job.id,
                retryTaskId: retryId,
                role: job.role,
                stage,
                contextVersion: current.contextVersion,
                failedAttempt: attempts,
                retryAttempt,
                maxAttempts: CONTROL_TASK_ATTEMPT_LIMIT,
                reasonCode,
                delaySeconds,
              },
            ],
          );
          return;
        }
        await client.query(
          `INSERT INTO audit_log(project_id,actor_id,action,object_id,result,redacted_summary,created_at)
           VALUES($1,actor_id(),'control.retry.exhausted',$2,'ok',$3,clock_timestamp())`,
          [
            current.projectId,
            current.id,
            {
              taskId: job.id,
              role: job.role,
              stage,
              contextVersion: current.contextVersion,
              failedAttempt: attempts,
              maxAttempts: CONTROL_TASK_ATTEMPT_LIMIT,
              reasonCode,
            },
          ],
        );
      }
      await this.change(client, current, 'running', current.phase, reason);
    });
  }
  /**
   * A sign-in that did not succeed is the sign-in agent's report, not a run
   * failure (as in Mo). The auth job ends with that report; tick then
   * starts the session agent, which reads it and decides what to ask.
   */
  async failAuth(
    scope: WorkerScope,
    proof: LeaseProof,
    input: {
      reasonCode: string;
      detail: string | null;
      credentialRisk?: true;
    },
  ): Promise<void> {
    await this.tx(async (client) => {
      const { job, run } = await this.validateLease(client, scope, proof, true);
      if (job.document.summary !== 'auth')
        throw new StorageError('POLICY_DENIED');
      if (run.status === 'cancelling' || TERMINAL.has(run.status)) return;
      const credentialFailure = isInvalidCredentialLoginFailure({
        reasonCode: input.reasonCode,
        text: input.detail,
      });
      const breakerOpen =
        input.detail === AUTH_PROFILE_BREAKER_MESSAGE ||
        (credentialFailure &&
          (await this.applyAuthCredentialBreaker(
            client,
            scope,
            proof,
            job,
            run,
            {
              reasonCode: input.reasonCode,
              detail: input.detail,
              ...(input.credentialRisk ? { credentialRisk: true } : {}),
            },
          )));
      if (breakerOpen)
        input = {
          reasonCode: 'AUTH_FAILED',
          detail: AUTH_PROFILE_BREAKER_MESSAGE,
        };
      const reasonCode = /^[A-Z][A-Z0-9_]{1,47}$/.test(input.reasonCode)
        ? input.reasonCode
        : 'AUTH_FAILED';
      const detail = breakerOpen
        ? AUTH_PROFILE_BREAKER_MESSAGE
        : typeof input.detail === 'string' && input.detail.trim()
          ? sanitizeText(input.detail).replace(/\s+/g, ' ').trim().slice(0, 300)
          : null;
      // Record the report while the job is still running: a terminal job
      // is immutable. The interruption then releases its session and slots.
      await client.query(
        "UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||$2::jsonb WHERE id=$1",
        [
          job.id,
          JSON.stringify({
            stage: 'auth',
            loginBlocked: {
              reasonCode,
              detail,
              ...(breakerOpen ? { breakerBlocked: true } : {}),
            },
          }),
        ],
      );
      await this.interrupt(client, run, job, 'interrupted');
    });
  }
  private async finalCaseRows(
    client: PoolClient,
    projectId: string,
    runId: string,
  ): Promise<FinalizeCaseRow[]> {
    return (
      await client.query<FinalizeCaseRow>(
        `SELECT c.id,v.document->>'status' status,
                  EXISTS(SELECT 1 FROM case_attempts a
                         WHERE a.project_id=c.project_id AND a.run_id=c.run_id
                           AND a.case_id=c.id) started
             FROM run_cases c
             LEFT JOIN LATERAL (
               SELECT verdict.document
                 FROM (
                   SELECT a.id AS attempt_id
                     FROM case_attempts a
                     JOIN jobs j ON j.project_id=a.project_id AND j.id=a.task_id
                    WHERE a.project_id=c.project_id AND a.run_id=c.run_id
                      AND a.case_id=c.id AND j.role<>'reproducer'
                    ORDER BY a.attempt_number DESC LIMIT 1
                 ) latest
                 JOIN verdicts verdict ON verdict.project_id=c.project_id
                   AND verdict.case_id=c.id
                   AND verdict.attempt_id=latest.attempt_id AND verdict.valid
                WHERE NOT EXISTS (
                  SELECT 1 FROM verdict_invalidations i
                   WHERE i.project_id=verdict.project_id
                     AND i.verdict_id=verdict.id
                )
             ) v ON TRUE
            WHERE c.project_id=$1 AND c.run_id=$2`,
        [projectId, runId],
      )
    ).rows;
  }
  async finalize(
    client: PoolClient,
    run: Run,
    reason: NonNullable<Run['terminationReason']>,
    status: 'completed' | 'cancelled',
    prefetch?: FinalizationPrefetch,
  ): Promise<void> {
    this.checkReproductionReportGate(client, run);
    const snapshot =
      prefetch ?? this.finalizationPrefetches.get(client)?.get(run.id);
    this.finalizationPrefetches.get(client)?.delete(run.id);
    let rows: FinalizeCaseRow[];
    if (!snapshot) {
      if (
        status === 'completed' &&
        reason === 'worker_failure' &&
        run.terminationReason === 'worker_failure' &&
        !(await this.hasUnresolvedWorkerFailure(client, run))
      )
        reason = 'normal';
      rows = await this.finalCaseRows(client, run.projectId, run.id);
    } else {
      const authority = (
        await client.query<{
          event_seq: string;
          version: number;
          context_version: number;
          status: Run['status'];
          phase: Run['phase'];
          termination_reason: Run['terminationReason'];
          effective_config: Run['effectiveConfig'];
          budget_used: BudgetUsed;
        }>(
          `SELECT r.event_seq,r.version,r.context_version,r.status,r.phase,
                  r.termination_reason,r.effective_config,
                  COALESCE(b.used,r.budget_used) AS budget_used
           FROM runs r LEFT JOIN run_budgets b
             ON b.project_id=r.project_id AND b.run_id=r.id
           WHERE r.project_id=$1 AND r.id=$2 FOR UPDATE OF r`,
          [run.projectId, run.id],
        )
      ).rows[0];
      if (!authority) throw new StorageError('NOT_FOUND');
      if (
        !snapshot.valid ||
        authority.event_seq !== snapshot.eventSeq ||
        authority.version !== snapshot.version
      ) {
        this.finalizationRetries.set(run.id, {
          reason,
          status,
          expectedRunStatus: run.status,
          expectedPhase: run.phase,
          expectedTerminationReason: run.terminationReason,
        });
        return;
      }
      run = {
        ...run,
        status: authority.status,
        phase: authority.phase,
        contextVersion: authority.context_version,
        terminationReason: authority.termination_reason,
        effectiveConfig: authority.effective_config,
        budgetUsed: authority.budget_used,
      };
      if (
        status === 'completed' &&
        reason === 'worker_failure' &&
        run.terminationReason === 'worker_failure' &&
        (snapshot.workerFailureUnresolved === null
          ? !(await this.hasUnresolvedWorkerFailure(client, run))
          : snapshot.workerFailureUnresolved === false)
      )
        reason = 'normal';
      // The prefetch only guesses which tick paths finalize. A miss must not
      // defer forever (each retry would guess the same): read under the lock.
      rows =
        snapshot.summaryRows ??
        (await this.finalCaseRows(client, run.projectId, run.id));
    }
    const summary = (await import('@localqa/domain')).summarize(
      rows.map((r) => r.status ?? (r.started ? 'inconclusive' : 'not_run')),
    );
    // Session-managed runs only: the shared rule (run-outcome.ts) decides
    // the terminal reason once, for both this run record and the report.
    const sessionFinish = await this.sessions.finishRun(
      client,
      run,
      reason,
      summary,
      status,
    );
    const hasSessionProgress = sessionFinish?.progress ?? false;
    const effectiveReason = (sessionFinish?.reason ?? reason) as typeof reason;
    // A model outage keeps a run that already produced something (executed
    // cases, explored pages or findings) as completed/partial. A run with no
    // progress at all still fails.
    const preserveCompleted =
      status === 'completed' &&
      preservesPartialProgress(effectiveReason) &&
      (summary.attempted > 0 || hasSessionProgress);
    const final = await this.change(
      client,
      run,
      status === 'completed' &&
        summary.attempted === 0 &&
        (effectiveReason === 'setup_failure' ||
          preservesPartialProgress(effectiveReason)) &&
        !preserveCompleted
        ? 'failed'
        : status,
      'finalize',
      effectiveReason,
      preserveCompleted && summary.attempted === 0
        ? 'partial'
        : completion(effectiveReason, summary),
    );
    await appendEvent(client, run.projectId, run.id, 'report.ready', {
      schemaVersion: 1,
      reportVersion: final.version,
      generatedAt: new Date().toISOString(),
    });
    // A granted exclusive auth lock otherwise outlives the run, and every
    // later run on the same profile fails auth with RATE_LIMITED.
    await client.query(
      "UPDATE auth_profile_run_locks SET status='released', released_at=clock_timestamp(), release_reason='run_finished' WHERE project_id=$1 AND run_id=$2 AND status='held'",
      [run.projectId, run.id],
    );
    await client.query(
      'UPDATE run_model_outage_waits SET waiting_since=NULL,exhausted_at=NULL,updated_at=clock_timestamp() WHERE project_id=$1 AND run_id=$2 AND waiting_since IS NOT NULL',
      [run.projectId, run.id],
    );
    await appendEvent(client, run.projectId, run.id, 'run.finished', final);
  }
}
