import type {
  Artifact,
  CriterionResult,
  HeartbeatResult,
  InputRequest,
  Lease,
  ToolCall,
  BrowserSnapshot,
  AuthProfile,
  CredentialMaterial,
  TaskRecording,
} from '@localqa/contracts';
import {
  StorageError,
  isTransientDatabaseError,
  runDTO,
  type LeaseProof,
  type WorkerScope,
} from '@localqa/storage';
import type { CallRecord } from '@localqa/model-gateway';
import { DomainError } from '@localqa/domain';
import { PREFETCH_RETRY, isRunStopping } from './core.js';
import type {
  Coordinator,
  Work,
  ActionGrant,
  StoppedRecordingArtifact,
} from './core.js';
import {
  BoundModel,
  type DecisionPayload,
  type ModelOptions,
  type AgentRoleName,
} from './model.js';
import { deferTaskForModelOutage } from './model-circuit.js';
import {
  deferTaskForInvalidImportedAuth,
  deferTaskForSignInRetry,
} from './sign-in-retry.js';
import { ArtifactStore, type ReplayAssetUpload } from './artifacts.js';
import {
  authRecognitionPayload,
  type AuthRecognitionResult,
  type AuthRecognitionSlot,
} from './auth-ai.js';
import { isErrorCode } from '@localqa/contracts';

export type RuntimeHeartbeatResult = HeartbeatResult & {
  validationDeferred?: boolean;
};

/** In-process internal service client. T06 must replace/bind it at verified service
 * identity boundary, never from an HTTP body/user cookie/model. Worker sees no DB/KEK. */
export class RuntimeClient {
  readonly #model: BoundModel;
  readonly #coordinator: Coordinator;
  readonly #scope: WorkerScope;
  readonly #artifacts: ArtifactStore;
  constructor(
    coordinator: Coordinator,
    scope: WorkerScope,
    artifacts: ArtifactStore,
    options: ModelOptions,
  ) {
    if (!scope.projectId || !scope.workerId || scope.workerId.length > 200)
      throw new StorageError('VALIDATION_ERROR');
    this.#coordinator = coordinator;
    this.#scope = Object.freeze({ ...scope });
    this.#artifacts = artifacts;
    this.#model = new BoundModel(coordinator, this.#scope, {
      ...options,
      readApprovedImage: (input) => this.#artifacts.readApprovedImage(input),
    });
  }
  claim(seconds = 45): Promise<Lease | null> {
    return this.#coordinator.claim(this.#scope, seconds);
  }
  work(proof: LeaseProof): Promise<Work> {
    return this.#coordinator.work(this.#scope, proof);
  }
  availableRunActions(proof: LeaseProof): Promise<number> {
    return this.#coordinator.availableRunActions(this.#scope, proof);
  }
  lookupRegressionLocator(
    proof: LeaseProof,
    source: import('@localqa/contracts').RegressionStepSource,
    locator: import('@localqa/contracts').Locator,
    pageUrl: string,
  ): Promise<string | null> {
    return this.#coordinator.lookupRegressionLocator(
      this.#scope,
      proof,
      source,
      locator,
      pageUrl,
    );
  }
  recordRegressionLocator(
    proof: LeaseProof,
    source: import('@localqa/contracts').RegressionStepSource,
    locator: import('@localqa/contracts').Locator,
    pageUrl: string,
    outcome: 'hit' | 'miss' | 'invalidated',
    resolved: boolean,
  ): Promise<void> {
    return this.#coordinator.recordRegressionLocator(
      this.#scope,
      proof,
      source,
      locator,
      pageUrl,
      outcome,
      resolved,
    );
  }
  async heartbeat(
    proof: LeaseProof,
    seconds = 45,
  ): Promise<RuntimeHeartbeatResult> {
    const heartbeat = await this.#coordinator.leases.heartbeat(
      this.#scope,
      proof,
      seconds,
    );
    if (heartbeat.cancelRequested) return heartbeat;
    // A context change is a lost lease, not a cancel (the contract Phase 2's
    // validateLease always had). Never renew auth from a stale context fence.
    if (heartbeat.contextVersion !== proof.contextVersion)
      throw new StorageError('LEASE_EXPIRED');

    // Renew private browser authority independently of run-row validation.
    // Phase 1 has already renewed the fenced job/lease; AuthExecutionManager
    // revalidates that exact token in its own short transaction. A run lock
    // timeout in Phase 2 can no longer starve this expiry renewal.
    try {
      await this.#coordinator.authExecution.renewForHeartbeat(
        this.#scope,
        proof,
      );
    } catch (error) {
      if (isTransientDatabaseError(error))
        return { ...heartbeat, validationDeferred: true };
      throw error;
    }
    try {
      return await this.#coordinator.tx(async (client) => {
        // Phase 2 is read/validation work. A shared run-row lock allows
        // concurrent heartbeats to validate without serializing on FOR UPDATE.
        await client.query("SET LOCAL lock_timeout = '3s'");
        const { run: previous, job } = await this.#coordinator.validateLease(
          client,
          this.#scope,
          proof,
          true,
          false,
          'share',
        );
        await this.#coordinator.pulse(
          client,
          this.#scope.projectId,
          previous.id,
        );
        const current = await runDTO(
          client,
          this.#scope.projectId,
          previous.id,
        );
        const run = await this.#coordinator.checkTimeBudget(client, current);
        const stopping = isRunStopping(run.terminationReason);
        const cancelRequested =
          heartbeat.cancelRequested ||
          !['queued', 'running'].includes(run.status) ||
          (stopping &&
            !(await this.#coordinator.stoppedTaskMayFinish(client, run, job)));
        return { ...heartbeat, cancelRequested };
      });
    } catch (error) {
      // Phase 1 already validated fencing and renewed leaseUntil. Preserve that
      // real renewal if Phase 2 encounters a transient DB error (e.g. 55P03
      // lock_timeout while another transaction holds the run lock).
      // Non-transient failures (LEASE_EXPIRED, SCOPE_CHANGED, BUDGET_EXCEEDED)
      // must still propagate immediately.
      if (error === PREFETCH_RETRY)
        return { ...heartbeat, validationDeferred: true };
      if (isTransientDatabaseError(error)) {
        return { ...heartbeat, validationDeferred: true };
      }
      throw error;
    }
  }
  authProfile(proof: LeaseProof): Promise<AuthProfile | null> {
    return this.#coordinator.authProfile(this.#scope, proof);
  }
  async requireAnonymousOrInput(proof: LeaseProof): Promise<boolean> {
    const profile = await this.authProfile(proof);
    if (profile && profile.mode !== 'none') {
      await this.#coordinator.waitForInput(
        this.#scope,
        proof,
        'auth_profile',
        'Configured authentication requires an approved adapter integration; refusing anonymous fallback',
      );
      return false;
    }
    return true;
  }
  async model(
    proof: LeaseProof,
    role: AgentRoleName,
    payload: DecisionPayload,
    criterionId?: string,
    signal?: AbortSignal,
  ): Promise<CallRecord> {
    const record = await this.#model.call(
      proof,
      role,
      payload,
      criterionId,
      signal,
    );
    // The caller may be the task itself or the Worker's retry-window timer.
    // Preserve the no-replay flag when converting the gateway record.
    if (record.errorCode === 'USER_CANCELLED')
      throw Object.assign(
        new DomainError('CANCELLED'),
        record.receivedContent ? { receivedContent: true } : {},
      );
    return record;
  }
  grant(
    proof: LeaseProof,
    call: ToolCall,
    source?: import('@localqa/contracts').RegressionStepSource,
    decisionNote?: unknown,
  ): Promise<ActionGrant> {
    return this.#coordinator.grantAction(
      this.#scope,
      proof,
      call,
      source,
      decisionNote,
    );
  }
  record(
    proof: LeaseProof,
    grant: ActionGrant,
    status: 'succeeded' | 'failed' | 'cancelled' | 'unknown',
    snapshot: BrowserSnapshot | null,
    evidence: string[] = [],
    reasonCode?: string | null,
    notDispatched?: true,
    noWriteObserved?: true,
  ): Promise<void> {
    return this.#coordinator.recordAction(
      this.#scope,
      proof,
      grant,
      status,
      snapshot,
      evidence,
      reasonCode,
      notDispatched,
      noWriteObserved,
    );
  }
  upload(
    proof: LeaseProof,
    artifact: Artifact,
    bytes: Uint8Array,
  ): Promise<Artifact> {
    return this.#artifacts.upload(
      this.#coordinator,
      this.#scope,
      proof,
      artifact,
      bytes,
    );
  }
  /** Store the images/fonts/stylesheets a recording needs, once per project. */
  saveReplayAssets(
    proof: LeaseProof,
    files: readonly ReplayAssetUpload[],
    stopped = false,
  ): Promise<string[]> {
    return this.#artifacts.saveReplayAssets(
      this.#coordinator,
      this.#scope,
      proof,
      files,
      stopped,
    );
  }
  /** Attach evidence captured before a cancelled/expired browser task. */
  saveStoppedRecording(
    proof: LeaseProof,
    artifacts: readonly StoppedRecordingArtifact[],
    recording: TaskRecording,
  ): Promise<void> {
    return this.#artifacts.uploadStopped(
      this.#coordinator,
      this.#scope,
      proof,
      artifacts,
      recording,
    );
  }
  finish(
    proof: LeaseProof,
    result: Record<string, unknown>,
    results?: CriterionResult[],
    reason?: string,
  ): Promise<void> {
    return this.#coordinator.finish(
      this.#scope,
      proof,
      result,
      results,
      reason,
    );
  }
  /** The sign-in agent could not sign in: report it without failing the run. */
  failAuth(
    proof: LeaseProof,
    input: {
      reasonCode: string;
      detail: string | null;
      credentialRisk?: true;
    },
  ): Promise<void> {
    return this.#coordinator.failAuth(this.#scope, proof, input);
  }
  stop(
    proof: LeaseProof,
    reason:
      'budget_limit' | 'worker_failure' | 'model_failure' | 'setup_failure',
    failure?: { code: string; outcome?: string },
  ): Promise<void> {
    return this.#coordinator.stopTask(this.#scope, proof, reason, failure);
  }
  deferModelOutage(
    proof: LeaseProof,
    failure: { code: string; outcome?: string },
  ): Promise<boolean> {
    return deferTaskForModelOutage(
      this.#coordinator,
      this.#scope,
      proof,
      failure,
    );
  }
  /** A transient task-local sign-in failure before any submit: retry later. */
  deferSignInRetry(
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
    return deferTaskForSignInRetry(
      this.#coordinator,
      this.#scope,
      proof,
      failure,
    );
  }
  deferInvalidImportedAuth(
    proof: LeaseProof,
    input: {
      sessionId: string;
      authStateId: string;
      reason: 'login_redirect' | 'http_unauthorized' | 'state_superseded';
      expiryRead?: {
        method: 'GET' | 'HEAD' | 'POST';
        path: string;
        status: 401 | 403;
      };
    },
  ): Promise<boolean> {
    return deferTaskForInvalidImportedAuth(
      this.#coordinator,
      this.#scope,
      proof,
      input,
    );
  }
  input(
    proof: LeaseProof,
    kind: InputRequest['kind'],
    prompt: string,
    expiresMs = 60000,
    options?: string[],
    sessionDecision?: unknown,
  ): Promise<InputRequest> {
    return this.#coordinator.waitForInput(
      this.#scope,
      proof,
      kind,
      prompt,
      expiresMs,
      options,
      sessionDecision,
    );
  }
  poll(): Promise<void> {
    return this.#coordinator.tick(this.#scope.projectId);
  }
  issueAuthOtp(proof: LeaseProof, sessionId: string) {
    return this.#coordinator.authOtp.issue(this.#scope, proof, sessionId);
  }
  consumeAuthOtp(proof: LeaseProof, sessionId: string, inputId: string) {
    return this.#coordinator.authOtp.consume(
      this.#scope,
      proof,
      sessionId,
      inputId,
    );
  }
  allocateAuthSession(
    proof: LeaseProof,
  ): Promise<import('./auth-execution.js').AuthSessionBinding> {
    return this.#coordinator.allocateAuthSession(this.#scope, proof);
  }
  allocateAuthImporterSession(proof: LeaseProof, authStateId: string) {
    return this.#coordinator.allocateAuthImporterSession(
      this.#scope,
      proof,
      authStateId,
    );
  }
  grantAuthImport(proof: LeaseProof, sessionId: string) {
    return this.#coordinator.grantAuthImport(this.#scope, proof, sessionId);
  }
  prepareAuthImport(proof: LeaseProof, sessionId: string, grantId: string) {
    return this.#coordinator.prepareAuthImport(
      this.#scope,
      proof,
      sessionId,
      grantId,
    );
  }
  beginAuthImport(proof: LeaseProof, sessionId: string, grantId: string) {
    return this.#coordinator.beginAuthImport(
      this.#scope,
      proof,
      sessionId,
      grantId,
    );
  }
  recordAuthImport(
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    receipt: import('./auth-import-service.js').AuthImportReceipt,
    outcome: import('./auth-import-service.js').AuthImportOutcome,
  ) {
    return this.#coordinator.recordAuthImport(
      this.#scope,
      proof,
      sessionId,
      grantId,
      receipt,
      outcome,
    );
  }
  issueAuthActivationTicket(
    proof: LeaseProof,
    sessionId: string,
  ): Promise<{ activationTicket: string }> {
    return this.#coordinator.issueAuthActivationTicket(
      this.#scope,
      proof,
      sessionId,
    );
  }
  activateAuthSession(
    proof: LeaseProof,
    sessionId: string,
    ticket: string,
  ): Promise<import('./auth-execution.js').AuthSessionBinding> {
    return this.#coordinator.activateAuthSession(
      this.#scope,
      proof,
      sessionId,
      ticket,
    );
  }
  authSession(
    proof: LeaseProof,
    sessionId: string,
  ): Promise<import('./auth-execution.js').AuthSessionBinding> {
    return this.#coordinator.authSession(this.#scope, proof, sessionId);
  }
  endAuthSession(
    proof: LeaseProof,
    sessionId: string,
    reason?: string,
  ): Promise<import('./auth-execution.js').AuthSessionBinding> {
    return this.#coordinator.endAuthSession(
      this.#scope,
      proof,
      sessionId,
      reason,
    );
  }
  recordAuthObservation(
    proof: LeaseProof,
    sessionId: string,
    snapshot: BrowserSnapshot,
  ): Promise<BrowserSnapshot> {
    return this.#coordinator.recordAuthObservation(
      this.#scope,
      proof,
      sessionId,
      snapshot,
    );
  }
  async recognizeAuth(
    proof: LeaseProof,
    sessionId: string,
    snapshotId: string,
    slot: AuthRecognitionSlot,
    signal?: AbortSignal,
  ): Promise<AuthRecognitionResult> {
    if (!['username', 'password', 'submit', 'otp', 'success'].includes(slot))
      throw new StorageError('VALIDATION_ERROR');
    const context = await this.#coordinator.tx((client) =>
      this.#coordinator.authStateService.authRecognitionContext(
        client,
        this.#scope,
        proof,
        sessionId,
        snapshotId,
      ),
    );
    const record = await this.#model.callAuthRecognition(
      proof,
      authRecognitionPayload(context.snapshot, slot, context.sensitiveValues),
      signal,
      context.sensitiveValues,
    );
    if (
      !['ok', 'repaired'].includes(record.requestResult) ||
      record.errorCode ||
      !record.data
    )
      throw Object.assign(
        new StorageError(
          record.errorCode && isErrorCode(record.errorCode)
            ? record.errorCode
            : 'SERVICE_UNAVAILABLE',
        ),
        record.receivedContent ? { receivedContent: true } : {},
      );
    return this.#coordinator.tx((client) =>
      this.#coordinator.authStateService.recordAuthRecognition(
        client,
        this.#scope,
        proof,
        sessionId,
        snapshotId,
        slot,
        record.data,
      ),
    );
  }
  grantAuth(
    proof: LeaseProof,
    request: import('./auth-actions.js').AuthActionRequest,
  ): Promise<import('./auth-actions.js').AuthPermit> {
    return this.#coordinator.grantAuth(this.#scope, proof, request);
  }
  beginAuthExecution(
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
  ): Promise<import('./auth-actions.js').AuthExecutionReceipt> {
    return this.#coordinator.beginAuthExecution(
      this.#scope,
      proof,
      sessionId,
      grantId,
    );
  }
  recordAuth(
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    receipt: import('./auth-actions.js').AuthExecutionReceipt,
    outcome: import('./auth-actions.js').AuthActionOutcome,
  ): Promise<void> {
    return this.#coordinator.recordAuth(
      this.#scope,
      proof,
      sessionId,
      grantId,
      receipt,
      outcome,
    );
  }
  finishAuth(
    proof: LeaseProof,
    sessionId: string,
    authStateId: string,
  ): Promise<void> {
    return this.#coordinator.finishAuth(
      this.#scope,
      proof,
      sessionId,
      authStateId,
    );
  }
  authMaterial(
    proof: LeaseProof,
    sessionId: string,
  ): Promise<CredentialMaterial> {
    return this.#coordinator.authMaterial(this.#scope, proof, sessionId);
  }
  recordAuthCriterion(
    proof: LeaseProof,
    sessionId: string,
    criterionResult: CriterionResult,
    snapshotId: string,
  ): Promise<{ gateId: string }> {
    return this.#coordinator.recordAuthCriterion(
      this.#scope,
      proof,
      sessionId,
      criterionResult,
      snapshotId,
    );
  }
  issueCaptureGrant(
    proof: LeaseProof,
    sessionId: string,
    gateId: string,
  ): Promise<{
    grant: import('@localqa/browser').AuthExportGrant;
    captureTicket: string;
  }> {
    return this.#coordinator.issueCaptureGrant(
      this.#scope,
      proof,
      sessionId,
      gateId,
    );
  }
  beginAuthCapture(
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    ticket: string,
  ): Promise<void> {
    return this.#coordinator.beginAuthCapture(
      this.#scope,
      proof,
      sessionId,
      grantId,
      ticket,
    );
  }
  captureAuthState(
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    ticket: string,
    state: import('@localqa/browser').ApprovedAuthState,
  ): Promise<import('./auth-state-service.js').AuthStateRef> {
    return this.#coordinator.captureAuthState(
      this.#scope,
      proof,
      sessionId,
      grantId,
      ticket,
      state,
    );
  }
  captureAndFinishSharedAuthState(
    proof: LeaseProof,
    sessionId: string,
    grantId: string,
    ticket: string,
    state: import('@localqa/browser').ApprovedAuthState,
  ): Promise<import('./auth-state-service.js').AuthStateRef> {
    return this.#coordinator.captureAndFinishSharedAuthState(
      this.#scope,
      proof,
      sessionId,
      grantId,
      ticket,
      state,
    );
  }
}
