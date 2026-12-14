import { randomUUID } from 'node:crypto';
import { validateContract, isErrorCode } from '@localqa/contracts';
import {
  createGateway,
  estimateTokens,
  hasPartialProviderOutput,
  isRetryableProviderTransportError,
  type ProviderAdapter,
  type GatewayProfile,
  type CallInput,
  type CallRecord,
} from '@localqa/model-gateway';
import {
  renderPrompt,
  renderAssertionPrompt,
  DECISION_SCHEMA,
  toolSchemasForRole,
  type AgentRole,
  type ToolProfile,
} from '@localqa/agents';
import type { Criterion, ModelRequest, RoleModels } from '@localqa/contracts';
import {
  StorageError,
  withTransientRetry,
  type WorkerScope,
  type LeaseProof,
} from '@localqa/storage';
import type { Coordinator } from './core.js';
import { signInKind } from './auth-execution.js';
import {
  checkModelCircuitAdmission,
  circuitBlockedRecord,
  circuitVerdict,
  markModelCircuitAlive,
  newCircuitObservation,
  observeProviderFailure,
  observeProviderResponse,
  recordModelCircuitOutage,
  releaseModelCircuitProbe,
  PROBE_LEASE_MARGIN_SECONDS,
  type CircuitAdmission,
  type CircuitObservation,
} from './model-circuit.js';

export type AgentRoleName = CallInput['role'];
export interface ModelOptions {
  adapter: ProviderAdapter;
  /** Selects a wire protocol from the persisted, frozen model profile. */
  adapterForKind?: (kind: GatewayProfile['kind']) => ProviderAdapter;
  allowTestStub?: boolean;
  profile: (id: string, version: number) => Promise<GatewayProfile>;
  decryptKey: (id: string, ciphertext: string) => string;
  /**
   * Reads one image whose row was already limited to this project, run, and task.
   * Absent means an image cannot be approved.
   */
  readApprovedImage?: (input: {
    projectId: string;
    runId: string;
    artifactId: string;
    sha256: string;
    byteLength: number;
  }) => Promise<{ mediaType: 'image/png' | 'image/jpeg'; bytes: Uint8Array }>;
}
export type DecisionPayload = Pick<
  CallInput,
  'purpose' | 'messages' | 'outputSchema' | 'maxOutputTokens'
> & { toolProfile?: ToolProfile };

/**
 * Worst-case output reserved for one call, per purpose. The model profile's
 * maxOutputTokens is the provider ceiling, but reserving all of it (for example
 * 32k on a reasoning profile) denies calls while used+reserved is still far
 * below the run limit. These caps bound both the reservation and the request,
 * so settlement never exceeds what was reserved. A caller asking for less keeps
 * its lower ceiling; reasoning models count thinking as output, so planning
 * keeps the largest allowance.
 */
export const OUTPUT_TOKEN_RESERVE: Record<string, number> = {
  plan: 16384,
  summarize: 8192,
  decide: 8192,
  assert: 4096,
  probe: 1024,
};
export function reservedOutputTokens(
  purpose: CallInput['purpose'],
  requested?: number,
): number {
  const cap = OUTPUT_TOKEN_RESERVE[purpose] ?? 8192;
  return requested === undefined ? cap : Math.min(requested, cap);
}

/**
 * Input allowance per purpose for a profile that declares its context window.
 * The window stays the hard ceiling; this keeps an agent loop from growing to
 * it. Explorer/executor calls append one page observation (about 4k estimated
 * tokens on a 200-node page) per step: unbounded, a 1M-window explorer reached
 * 63k input tokens by step 20, slowed past the call deadline and lost its
 * report. The gateway trims the oldest tool turns to fit, keeping the task.
 * Assertions are left to the window: they are single calls and may carry a
 * screenshot. Without a configured window the old 12k input still applies.
 */
export const INPUT_TOKEN_ALLOWANCE: Partial<
  Record<CallInput['purpose'], number>
> = {
  plan: 96000,
  summarize: 96000,
  decide: 32000,
};
export function inputTokenAllowance(
  purpose: CallInput['purpose'],
  contextWindowTokens: number | undefined,
): { maxInputTokens: number } | Record<string, never> {
  if (contextWindowTokens === undefined) return { maxInputTokens: 12000 };
  const allowance = INPUT_TOKEN_ALLOWANCE[purpose];
  return allowance === undefined ? {} : { maxInputTokens: allowance };
}

/** Deeper reasoning takes longer: a planner at "max" effort often needs more
 * than two minutes, and one timeout ended a whole session. */
const EFFORT_TIMEOUT_FACTOR: Partial<Record<string, number>> = {
  high: 2,
  xhigh: 3,
  max: 5,
};
export function modelCallTimeoutMs(
  purpose: DecisionPayload['purpose'],
  reasoningEffort?: string,
): number {
  const base = purpose === 'plan' || purpose === 'summarize' ? 120000 : 60000;
  return base * (EFFORT_TIMEOUT_FACTOR[reasoningEffort ?? ''] ?? 1);
}
export function roleToolSchemas(
  role: AgentRoleName,
  profile: ToolProfile = 'default',
): { name: string; parameters: Record<string, unknown> }[] {
  if (role === 'assertion') return [];
  return toolSchemasForRole(role as AgentRole, profile);
}

const ALLOWED: Record<string, readonly AgentRoleName[]> = {
  coordinator: ['coordinator', 'planner'],
  explorer: ['explorer'],
  executor: ['executor', 'assertion'],
  reproducer: ['reproducer', 'assertion'],
  finalizer: ['finalizer'],
};

/** Lease job role plus purpose selects one frozen binding. Assertion is its own binding. */
export function frozenModelSelection(
  jobRole: string,
  purpose: DecisionPayload['purpose'],
): { role: AgentRoleName; binding: keyof RoleModels } {
  if (purpose === 'assert') {
    if (jobRole !== 'executor' && jobRole !== 'reproducer')
      throw new StorageError('FORBIDDEN');
    return { role: 'assertion', binding: 'assertion' };
  }
  if (purpose === 'plan') {
    if (jobRole !== 'coordinator') throw new StorageError('FORBIDDEN');
    return { role: 'planner', binding: 'coordinator' };
  }
  if (purpose === 'summarize') {
    if (jobRole !== 'finalizer') throw new StorageError('FORBIDDEN');
    return { role: 'finalizer', binding: 'coordinator' };
  }
  if (purpose !== 'decide') throw new StorageError('VALIDATION_ERROR');
  if (jobRole === 'coordinator')
    return { role: 'coordinator', binding: 'coordinator' };
  if (jobRole === 'explorer') return { role: 'explorer', binding: 'explorer' };
  if (jobRole === 'executor') return { role: 'executor', binding: 'executor' };
  if (jobRole === 'reproducer')
    return { role: 'reproducer', binding: 'reproducer' };
  throw new StorageError('FORBIDDEN');
}
/** Stored fields only. Extra document keys are dropped; messages are not a source. */
function canonicalCriterion(value: unknown): Criterion | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const candidate: Record<string, unknown> = {
    id: row['id'],
    kind: row['kind'],
    description: row['description'],
    sourceKind: row['sourceKind'],
    sourceRef: row['sourceRef'],
  };
  if (row['locator'] !== undefined) candidate['locator'] = row['locator'];
  if (row['expectedValue'] !== undefined)
    candidate['expectedValue'] = row['expectedValue'];
  const checked = validateContract('Criterion', candidate);
  return checked.success ? checked.data : null;
}

const IMAGE_BYTE_LIMIT = 25 * 1024 * 1024;
/** Shared two-backoff policy for 429 and eligible transient provider errors.
 * Gateway retries stay within one BoundModel call/deadline, so P10 records one
 * final circuit verdict while each adapter send still gets its own budget.
 */
const MODEL_RETRY_DELAYS_MS = [2000, 4000] as const;

interface ApprovedImageClaim {
  id: string;
  sha256: string;
  byteLength: number;
}

interface FrozenCall {
  profile: GatewayProfile;
  circuit: CircuitAdmission;
  evidence: string[];
  criterion: Criterion | null;
  role: AgentRoleName;
  runId: string;
  images: ApprovedImageClaim[];
}

function imageArtifactIds(
  messages: readonly {
    content: readonly { type: string; artifactId?: string }[];
  }[],
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type !== 'image' || typeof part.artifactId !== 'string')
        continue;
      if (seen.has(part.artifactId)) continue;
      seen.add(part.artifactId);
      ids.push(part.artifactId);
    }
  }
  return ids;
}

export class BoundModel {
  constructor(
    private coordinator: Coordinator,
    private scope: WorkerScope,
    private options: ModelOptions,
  ) {}

  /**
   * Lease, grant, and model_requests wrapper shared by worker decisions and HTTP complete.
   * criterionId is legal only for purpose assert. It must match a criterion on the current
   * lease job's frozen RunCase in this project. Messages are not an id source.
   */
  private async loadFrozen(
    proof: LeaseProof,
    purpose: DecisionPayload['purpose'],
    expectedRole?: AgentRoleName,
    criterionId?: string,
    requestedProfileId?: string,
    messages: readonly {
      content: readonly { type: string; artifactId?: string }[];
    }[] = [],
  ): Promise<FrozenCall> {
    // Short transaction 1: validate lease and read frozen binding, then release
    // the connection and row lock before invoking options.profile(...) (which
    // opens its own DB read + vault decryption in production).
    const initial = await this.coordinator.tx(async (client) => {
      const { job, run } = await this.coordinator.validateLease(
        client,
        this.scope,
        proof,
      );
      if (expectedRole && !ALLOWED[job.role]?.includes(expectedRole))
        throw new StorageError('FORBIDDEN');
      const selected = frozenModelSelection(job.role, purpose);
      if (expectedRole && selected.role !== expectedRole)
        throw new StorageError('FORBIDDEN');
      if (!expectedRole && !ALLOWED[job.role]?.includes(selected.role))
        throw new StorageError('FORBIDDEN');
      const binding = run.effectiveConfig.models[selected.binding];
      if (requestedProfileId && requestedProfileId !== binding.profileId)
        throw new StorageError('MODEL_NOT_CONFIGURED');
      // A requested profile mismatch stays MODEL_NOT_CONFIGURED. After that,
      // criterionId is rejected unless this call is an assert.
      if (purpose !== 'assert' && criterionId !== undefined)
        throw new StorageError('VALIDATION_ERROR');
      if (purpose === 'assert' && !criterionId)
        throw new StorageError('VALIDATION_ERROR');
      return {
        binding: {
          profileId: binding.profileId,
          version: binding.version,
        },
        selected,
        runId: job.run_id,
        jobId: job.id,
      };
    });

    // Outside any transaction: load profile version and decrypt credentials.
    const profile = await this.options.profile(
      initial.binding.profileId,
      initial.binding.version,
    );
    if (
      profile.id !== initial.binding.profileId ||
      profile.version !== initial.binding.version
    )
      throw new StorageError('VERSION_CONFLICT');

    // Short transaction 2: re-validate lease and binding against concurrent
    // drift/revocation, verify frozen version + grant + artifacts, and admit
    // through the circuit breaker.
    return this.coordinator.tx(async (client) => {
      const { job, run } = await this.coordinator.validateLease(
        client,
        this.scope,
        proof,
      );
      if (expectedRole && !ALLOWED[job.role]?.includes(expectedRole))
        throw new StorageError('FORBIDDEN');
      const selected = frozenModelSelection(job.role, purpose);
      if (expectedRole && selected.role !== expectedRole)
        throw new StorageError('FORBIDDEN');
      if (!expectedRole && !ALLOWED[job.role]?.includes(selected.role))
        throw new StorageError('FORBIDDEN');
      const binding = run.effectiveConfig.models[selected.binding];
      if (requestedProfileId && requestedProfileId !== binding.profileId)
        throw new StorageError('MODEL_NOT_CONFIGURED');
      if (
        selected.role !== initial.selected.role ||
        selected.binding !== initial.selected.binding ||
        binding.profileId !== initial.binding.profileId ||
        binding.version !== initial.binding.version ||
        job.run_id !== initial.runId ||
        job.id !== initial.jobId
      )
        throw new StorageError('VERSION_CONFLICT');
      const row = (
        await client.query(
          'SELECT v.document FROM model_profile_versions v JOIN model_profile_grants g ON g.profile_id=v.profile_id WHERE v.profile_id=$1 AND v.version=$2 AND g.project_id=$3',
          [binding.profileId, binding.version, this.scope.projectId],
        )
      ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      const frozenFormat = row.document.responseFormat ?? 'json_schema';
      if (
        profile.configuredModelId !== row.document.configuredModelId ||
        profile.endpoint !== row.document.endpoint ||
        (profile.responseFormat ?? 'json_schema') !== frozenFormat ||
        (profile.kind === 'stub' && !this.options.allowTestStub) ||
        (profile.kind !== 'stub' &&
          !['ready', 'degraded'].includes(row.document.status))
      )
        throw new StorageError('MODEL_NOT_CONFIGURED');
      let found: Criterion | null = null;
      if (purpose === 'assert') {
        const definition = job.case_id
          ? (
              await client.query(
                'SELECT document FROM run_cases WHERE project_id=$1 AND id=$2 AND frozen',
                [this.scope.projectId, job.case_id],
              )
            ).rows[0]?.document
          : null;
        const criteria = Array.isArray(definition?.criteria)
          ? definition.criteria
          : [];
        const match = criteria.find(
          (item: { id?: string }) => item?.id === criterionId,
        );
        found = canonicalCriterion(match);
        if (!found) throw new StorageError('NOT_FOUND');
      }
      const evidence = (
        await client.query(
          'SELECT id FROM artifacts WHERE project_id=$1 AND run_id=$2 AND task_id=$3',
          [this.scope.projectId, job.run_id, job.id],
        )
      ).rows.map((item: { id: string }) => item.id);
      const imageIds = imageArtifactIds(messages);
      const images: ApprovedImageClaim[] = [];
      if (imageIds.length > 0) {
        if (profile.capabilities.imageInput !== true)
          throw new StorageError('MODEL_CAPABILITY_MISSING');
        if (!this.options.readApprovedImage)
          throw new StorageError('MODEL_NOT_CONFIGURED');
        for (const artifactId of imageIds) {
          const document = (
            await client.query(
              'SELECT document FROM artifacts WHERE project_id=$1 AND run_id=$2 AND task_id=$3 AND id=$4',
              [this.scope.projectId, job.run_id, job.id, artifactId],
            )
          ).rows[0]?.document as Record<string, unknown> | undefined;
          if (!document || document['status'] !== 'available')
            throw new StorageError('NOT_FOUND');
          // The row columns already select this project, run, and task. The
          // stored metadata must name that same scope before hash or disk.
          if (
            document['id'] !== artifactId ||
            document['projectId'] !== this.scope.projectId ||
            document['runId'] !== job.run_id ||
            document['taskId'] !== job.id
          )
            throw new StorageError('NOT_FOUND');
          const redaction = document['redaction'];
          if (redaction !== 'applied' && redaction !== 'not_needed')
            throw new StorageError('VALIDATION_ERROR');
          const byteLength = document['bytes'];
          const sha256 = document['sha256'];
          if (
            typeof byteLength !== 'number' ||
            !Number.isInteger(byteLength) ||
            byteLength < 1 ||
            typeof sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/i.test(sha256)
          )
            throw new StorageError('VALIDATION_ERROR');
          if (byteLength > IMAGE_BYTE_LIMIT)
            throw new StorageError('ARTIFACT_TOO_LARGE');
          images.push({
            id: artifactId,
            sha256: sha256.toLowerCase(),
            byteLength,
          });
        }
      }
      // Last, so a refused call never holds the half-open probe slot.
      const circuit = await checkModelCircuitAdmission(
        client,
        binding.profileId,
        proof.taskId,
        modelCallTimeoutMs(purpose, profile.reasoningEffort) / 1000 +
          PROBE_LEASE_MARGIN_SECONDS,
      );
      return {
        profile,
        circuit,
        evidence,
        criterion: found,
        role: selected.role,
        runId: job.run_id,
        images,
      };
    });
  }

  private async materializeImages(
    bound: FrozenCall,
  ): Promise<
    Map<string, { mediaType: 'image/png' | 'image/jpeg'; bytes: Uint8Array }>
  > {
    const ready = new Map<
      string,
      { mediaType: 'image/png' | 'image/jpeg'; bytes: Uint8Array }
    >();
    if (bound.images.length === 0) return ready;
    const reader = this.options.readApprovedImage;
    if (!reader) throw new StorageError('MODEL_NOT_CONFIGURED');
    for (const image of bound.images) {
      ready.set(
        image.id,
        await reader({
          projectId: this.scope.projectId,
          runId: bound.runId,
          artifactId: image.id,
          sha256: image.sha256,
          byteLength: image.byteLength,
        }),
      );
    }
    return ready;
  }

  private adapterFor(profile: GatewayProfile): ProviderAdapter {
    return this.options.adapterForKind?.(profile.kind) ?? this.options.adapter;
  }

  private budgetAdapter(
    proof: LeaseProof,
    role: AgentRoleName,
    profile: GatewayProfile,
    budgetDenied: { current: boolean },
    signal?: AbortSignal,
    timeoutMs = modelCallTimeoutMs('decide', profile.reasoningEffort),
    observation?: CircuitObservation,
    requestIds: string[] = [],
    agentPromptVersion?: string,
  ): ProviderAdapter {
    const metadata = new WeakMap<
      object,
      { inputTokens: number; maxOutputTokens: number }
    >();
    const delegate =
      this.options.adapterForKind?.(profile.kind) ?? this.options.adapter;
    const coordinator = this.coordinator;
    const scope = this.scope;
    return {
      kind: delegate.kind,
      version: delegate.version,
      build(input) {
        const built = delegate.build(input);
        if (!built.body || typeof built.body !== 'object')
          throw new StorageError('VALIDATION_ERROR');
        metadata.set(built.body, {
          // Responses projects and inlines the schema before sending. Use
          // that same estimate for admission and unreported input usage.
          inputTokens:
            built.estimatedInputTokens ??
            (estimateTokens(JSON.stringify(input)) ?? 1) + 128,
          maxOutputTokens: input.maxOutputTokens,
        });
        return built;
      },
      async send(input, providerSignal) {
        const meta = metadata.get(input.body as object);
        if (!meta) throw new StorageError('VALIDATION_ERROR');
        // One request id for the whole call: a retried reservation is idempotent
        // (same task+fence+amount), so a transient pool timeout before the
        // provider call can never double-charge the run budget.
        const requestId = randomUUID();
        const reservation = await withTransientRetry(
          () =>
            coordinator.tx(async (client) => {
              const r = await coordinator.reserve(
                client,
                scope,
                proof,
                'model',
                {
                  modelCalls: 1,
                  totalTokens: meta.inputTokens + meta.maxOutputTokens,
                },
                requestId,
              );
              const { job, run } = await coordinator.validateLease(
                client,
                scope,
                proof,
              );
              // validateLease locked this job. Persist once per version, including
              // across resumed leases, only when an agent request reaches send.
              const stage = job.result?.['stage'] ?? job.document?.summary;
              if (
                agentPromptVersion &&
                (stage === 'execute' ||
                  stage === 'reproduce' ||
                  stage === 'explore')
              ) {
                const previous = job.result?.['promptVersion'];
                const versions = Array.isArray(previous)
                  ? previous
                  : typeof previous === 'string'
                    ? [previous]
                    : [];
                if (!versions.includes(agentPromptVersion)) {
                  const promptVersion = versions.length
                    ? [...versions, agentPromptVersion]
                    : agentPromptVersion;
                  await client.query(
                    "UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||$2::jsonb WHERE id=$1",
                    [job.id, { promptVersion }],
                  );
                }
              }
              await client.query(
                "INSERT INTO model_requests(request_id,project_id,run_id,task_id,fencing_token,reservation_id,status,redacted_diagnostic) VALUES($1,$2,$3,$4,$5,$6,'reserved',$7)",
                [
                  r.requestId,
                  scope.projectId,
                  run.id,
                  job.id,
                  proof.fencingToken,
                  r.id,
                  {
                    role,
                    profileId: profile.id,
                    profileVersion: profile.version,
                    configuredModelId: profile.configuredModelId,
                    timeoutMs,
                    usageSource: 'unknown',
                  },
                ],
              );
              return r;
            }),
          { attempts: 3, delaysMs: [150, 300] },
        ).catch((error) => {
          if (error instanceof StorageError && error.code === 'BUDGET_EXCEEDED')
            budgetDenied.current = true;
          throw error;
        });
        requestIds.push(reservation.requestId);
        const started = Date.now();
        // Accounting may fail after the provider has already returned a
        // partial turn. A later error must not make that turn replayable.
        let receivedContent = false;
        try {
          const response = await delegate
            .send(
              input,
              signal
                ? AbortSignal.any([providerSignal, signal])
                : providerSignal,
            )
            .catch((error: unknown) => {
              if (observation)
                observeProviderFailure(
                  observation,
                  signal?.aborted
                    ? 'CANCELLED'
                    : providerSignal.aborted
                      ? 'MODEL_TIMEOUT'
                      : typeof error === 'object' &&
                          error !== null &&
                          'code' in error &&
                          isErrorCode(error.code)
                        ? error.code
                        : 'SERVICE_UNAVAILABLE',
                );
              throw error;
            });
          receivedContent = response.receivedContent === true;
          if (observation)
            observeProviderResponse(
              observation,
              response.httpStatus,
              response.errorCode,
            );
          const latencyMs = Math.max(0, Date.now() - started);
          const validUsage =
            response.usage &&
            Number.isSafeInteger(response.usage.inputTokens) &&
            response.usage.inputTokens >= 0 &&
            Number.isSafeInteger(response.usage.outputTokens) &&
            response.usage.outputTokens >= 0;
          const failedResponse =
            response.errorCode !== null || response.httpStatus >= 400;
          const source = validUsage ? 'reported' : 'estimated';
          // A failed attempt without reported usage settles its input estimate
          // only: an upstream error envelope is not generated output, so its
          // output stays unknown and the output reservation is released. Each
          // retried attempt settles on its own (P16 review D1).
          const tokens = validUsage
            ? response.usage!.inputTokens + response.usage!.outputTokens
            : failedResponse
              ? meta.inputTokens
              : meta.inputTokens +
                (estimateTokens(response.raw) ?? meta.maxOutputTokens);
          await coordinator.settle(
            scope,
            proof,
            reservation.id,
            { modelCalls: 1, totalTokens: tokens },
            source,
          );
          await coordinator.tx(async (client) => {
            const alreadyUnknown =
              (
                await client.query(
                  'SELECT status FROM budget_reservations WHERE id=$1 AND project_id=$2',
                  [reservation.id, scope.projectId],
                )
              ).rows[0]?.status === 'unknown';
            await client.query(
              'UPDATE model_requests SET status=$4,redacted_diagnostic=redacted_diagnostic||$2::jsonb WHERE request_id=$1 AND project_id=$3',
              [
                reservation.requestId,
                JSON.stringify({
                  usageSource: alreadyUnknown ? 'unknown' : source,
                  ...(alreadyUnknown ? { lateUsageSource: source } : {}),
                  inputTokens: validUsage
                    ? response.usage!.inputTokens
                    : meta.inputTokens,
                  outputTokens: validUsage
                    ? response.usage!.outputTokens
                    : failedResponse
                      ? null
                      : tokens - meta.inputTokens,
                  configuredModelId: input.model,
                  reportedModelId: response.reportedModelId,
                  httpStatus: response.httpStatus,
                  providerStatus: response.providerStatus ?? null,
                  providerFailureSource: response.failureSource ?? null,
                  outputMetadata: response.outputMetadata ?? null,
                  errorCode: response.errorCode,
                  latencyMs,
                }),
                scope.projectId,
                alreadyUnknown ? 'unknown' : 'settled',
              ],
            );
          });
          return response;
        } catch (error) {
          receivedContent ||= hasPartialProviderOutput(error);
          const retryableTransport =
            !receivedContent && isRetryableProviderTransportError(error);
          const errorCode = signal?.aborted
            ? 'CANCELLED'
            : providerSignal.aborted
              ? 'MODEL_TIMEOUT'
              : typeof error === 'object' &&
                  error !== null &&
                  'code' in error &&
                  isErrorCode(error.code)
                ? error.code
                : 'SERVICE_UNAVAILABLE';
          await coordinator
            .settle(scope, proof, reservation.id, reservation.amount, 'unknown')
            .catch(() => {});
          await coordinator
            .tx((client) =>
              client.query(
                "UPDATE model_requests SET status='unknown',redacted_diagnostic=redacted_diagnostic||$2::jsonb WHERE request_id=$1 AND project_id=$3",
                [
                  reservation.requestId,
                  JSON.stringify({
                    errorCode,
                    providerFailureSource: 'transport',
                    retryableTransport,
                    timeoutMs,
                    latencyMs: Date.now() - started,
                    usageSource: 'unknown',
                  }),
                  scope.projectId,
                ],
              ),
            )
            .catch(() => {});
          throw Object.assign(new Error(errorCode), {
            code: errorCode,
            ...(receivedContent ? { receivedContent: true } : {}),
            ...(retryableTransport ? { retryableTransport: true } : {}),
          });
        }
      },
    };
  }

  private async finish(
    proof: LeaseProof,
    budgetDenied: { current: boolean },
    record: CallRecord,
    circuit?: {
      bound: FrozenCall;
      observation: CircuitObservation;
    },
    requestIds: readonly string[] = [],
  ): Promise<CallRecord> {
    const verdict = circuit
      ? circuitVerdict(record, circuit.observation)
      : 'none';
    const breaker = circuit && {
      projectId: this.scope.projectId,
      runId: circuit.bound.runId,
      taskId: proof.taskId,
      profileId: circuit.bound.profile.id,
      probe: circuit.bound.circuit.probe,
      admittedAt: circuit.bound.circuit.admittedAt,
    };
    // A provider outage is counted in its own short transaction.
    if (circuit && breaker && verdict === 'outage')
      await recordModelCircuitOutage(this.coordinator, {
        ...breaker,
        httpStatus: circuit.observation.lastHttpStatus,
      });
    // Cancelled, timed out, rate limited or never sent: no evidence about the
    // provider. A probe frees its slot and the breaker keeps its state.
    const releaseProbe =
      circuit && breaker && verdict === 'none' && circuit.bound.circuit.probe
        ? breaker
        : null;
    if (budgetDenied.current) {
      if (releaseProbe)
        await this.coordinator
          .tx((client) =>
            releaseModelCircuitProbe(
              client,
              releaseProbe.profileId,
              releaseProbe.taskId,
            ),
          )
          .catch(() => {});
      throw new StorageError('BUDGET_EXCEEDED');
    }
    if (record.requestResult === 'malformed')
      // Operator diagnostics: fixed categories and schema paths, no output text.
      console.warn(
        JSON.stringify({
          event: 'model.output.malformed',
          taskId: proof.taskId,
          role: record.role,
          purpose: record.purpose,
          profileId: record.profileId,
          modelId: record.modelId,
          repairCount: record.repairCount,
          validationFailureKind: record.validationFailureKind ?? null,
          providerStatus: record.providerStatus ?? null,
          outputShapeTrace: record.outputShapeTrace ?? [],
          outputShapeDiagnostics: record.outputShapeDiagnostics ?? [],
          schemaErrorTrace: record.schemaErrorTrace ?? [],
        }),
      );
    // Model output cannot dispatch itself; authority is rechecked after the awaited provider.
    try {
      await this.coordinator.tx(async (client) => {
        await this.coordinator.validateLease(client, this.scope, proof);
        if (circuit && requestIds.length > 0)
          await client.query(
            `UPDATE model_requests
             SET redacted_diagnostic=redacted_diagnostic || $5::jsonb
             WHERE project_id=$1 AND run_id=$2 AND task_id=$3
               AND request_id=ANY($4::uuid[])`,
            [
              this.scope.projectId,
              circuit.bound.runId,
              proof.taskId,
              requestIds,
              {
                repairCount: record.repairCount,
                schemaErrorTrace: (record.schemaErrorTrace ?? []).slice(0, 6),
                outputShapeTrace: record.outputShapeTrace ?? [],
                outputShapeDiagnostics: record.outputShapeDiagnostics ?? [],
              },
            ],
          );
        // The admission timestamp protects a newer open trip from an older
        // logical call; half-open calls must additionally own the probe slot.
        if (breaker && verdict === 'alive')
          await markModelCircuitAlive(client, breaker);
        else if (releaseProbe)
          await releaseModelCircuitProbe(
            client,
            releaseProbe.profileId,
            releaseProbe.taskId,
          );
      });
    } catch (error) {
      if (releaseProbe)
        await this.coordinator
          .tx((client) =>
            releaseModelCircuitProbe(
              client,
              releaseProbe.profileId,
              releaseProbe.taskId,
            ),
          )
          .catch(() => {});
      throw error;
    }
    return record;
  }

  async call(
    proof: LeaseProof,
    role: AgentRoleName,
    payload: DecisionPayload,
    criterionId?: string,
    signal?: AbortSignal,
  ): Promise<CallRecord> {
    const allowed = new Set([
      'purpose',
      'messages',
      'outputSchema',
      'maxOutputTokens',
      'toolProfile',
    ]);
    if (Object.keys(payload).some((key) => !allowed.has(key)))
      throw new StorageError('VALIDATION_ERROR');
    const { toolProfile: selectedToolProfile, ...modelPayload } = payload;
    const toolProfile = selectedToolProfile ?? 'default';
    if (
      toolProfile !== 'default' &&
      (toolProfile !== 'regression_ai_action' ||
        payload.purpose !== 'decide' ||
        (role !== 'executor' && role !== 'reproducer'))
    )
      throw new StorageError('VALIDATION_ERROR');
    const bound = await this.loadFrozen(
      proof,
      modelPayload.purpose,
      role,
      criterionId,
      undefined,
      modelPayload.messages,
    );
    if (
      !validateContract('ModelRequest', {
        ...modelPayload,
        taskId: proof.taskId,
        profileId: bound.profile.id,
        contextVersion: proof.contextVersion,
      }).success
    )
      throw new StorageError('VALIDATION_ERROR');
    if (
      modelPayload.purpose !==
      (role === 'assertion'
        ? 'assert'
        : role === 'planner'
          ? 'plan'
          : role === 'finalizer'
            ? 'summarize'
            : 'decide')
    )
      throw new StorageError('VALIDATION_ERROR');
    const prompt =
      role === 'assertion'
        ? renderAssertionPrompt()
        : renderPrompt(role, toolProfile);
    const budgetDenied = { current: false };
    const requestIds: string[] = [];
    if (!bound.circuit.allowed)
      return this.finish(
        proof,
        budgetDenied,
        circuitBlockedRecord({
          method:
            role === 'assertion' ? 'evaluateCriterion' : 'generateDecision',
          profile: bound.profile,
          adapterVersion: this.adapterFor(bound.profile).version,
          promptVersion: prompt.version,
          role,
          purpose: payload.purpose,
        }),
      );
    const images = await this.materializeImages(bound);
    const observation = newCircuitObservation();
    const gateway = createGateway({
      rateLimitRetry: {
        delaysMs: MODEL_RETRY_DELAYS_MS,
        ...(signal ? { signal } : {}),
      },
      profiles: [bound.profile],
      decryptKey: this.options.decryptKey,
      resolveArtifact: (artifactId) => images.get(artifactId) ?? null,
      adapter: this.budgetAdapter(
        proof,
        role,
        bound.profile,
        budgetDenied,
        signal,
        modelCallTimeoutMs(payload.purpose, bound.profile.reasoningEffort),
        observation,
        requestIds,
        prompt.version,
      ),
    });
    const input: CallInput = {
      ...modelPayload,
      taskId: proof.taskId,
      profileId: bound.profile.id,
      contextVersion: proof.contextVersion,
      role,
      promptVersion: prompt.version,
      approvedImageIds: bound.images.map((image) => image.id),
      toolSchemas: roleToolSchemas(role, toolProfile),
      // Longer planning/summaries share one bounded deadline across retries.
      // Lease heartbeats, cancellation and run budgets remain authoritative.
      timeoutMs: modelCallTimeoutMs(
        payload.purpose,
        bound.profile.reasoningEffort,
      ),
      // json_object mode appends the *canonical* output schema to the prompt;
      // 4k truncated otherwise valid coordinator/planner inputs before any
      // provider call. Use the gateway's still-bounded 12k input allowance,
      // unless the model profile declares its own context window: then a
      // per-purpose allowance bounds it (a fixed 12k cut explorer calls on
      // 1M-token models; no bound let them grow until they timed out).
      ...inputTokenAllowance(
        payload.purpose,
        bound.profile.contextWindowTokens,
      ),
      // Budget reservation is input estimate + this value; keep it per-purpose
      // instead of the whole profile ceiling.
      maxOutputTokens: reservedOutputTokens(
        payload.purpose,
        payload.maxOutputTokens,
      ),
      knownEvidenceIds: bound.evidence,
      ...(bound.criterion ? { criterion: bound.criterion } : {}),
    };
    const record =
      role === 'assertion'
        ? await gateway.evaluateCriterion(input)
        : await gateway.generateDecision(input);
    return this.finish(
      proof,
      budgetDenied,
      record,
      { bound, observation },
      requestIds,
    );
  }

  /** Auth recognition is a read-only schema call, with no model tools. */
  async callAuthRecognition(
    proof: LeaseProof,
    payload: DecisionPayload,
    signal?: AbortSignal,
    sensitiveValues: readonly string[] = [],
  ): Promise<CallRecord> {
    // The run's auth job uses the executor binding; a session agent signing
    // in itself uses its own role's binding and budget.
    const role = await this.coordinator.tx(async (client) => {
      const { job, run } = await this.coordinator.validateLease(
        client,
        this.scope,
        proof,
      );
      const kind = await signInKind(this.coordinator, client, job, run);
      if (
        !kind ||
        (job.role !== 'executor' && job.role !== 'reproducer') ||
        (kind === 'auth' && job.role !== 'executor')
      )
        throw new StorageError('POLICY_DENIED');
      return job.role;
    });
    if (
      payload.purpose !== 'decide' ||
      payload.messages.some((message) =>
        message.content.some((part) => part.type !== 'text'),
      )
    )
      throw new StorageError('VALIDATION_ERROR');
    const bound = await this.loadFrozen(
      proof,
      'decide',
      role,
      undefined,
      undefined,
      payload.messages,
    );
    const egressGuards = {
      // The auth agent already scrubs its payload. Passing the same values to
      // the gateway makes the guarantee hold at the egress boundary too, so a
      // future change to the payload builder cannot leak a credential.
      sensitiveValues: sensitiveValues.filter(Boolean).slice(0, 16),
    };
    if (
      !validateContract('ModelRequest', {
        ...payload,
        ...egressGuards,
        taskId: proof.taskId,
        profileId: bound.profile.id,
        contextVersion: proof.contextVersion,
      }).success
    )
      throw new StorageError('VALIDATION_ERROR');
    const budgetDenied = { current: false };
    const requestIds: string[] = [];
    if (!bound.circuit.allowed)
      return this.finish(
        proof,
        budgetDenied,
        circuitBlockedRecord({
          method: 'generateDecision',
          profile: bound.profile,
          adapterVersion: this.adapterFor(bound.profile).version,
          promptVersion: 'auth.ai.1',
          role,
          purpose: 'decide',
        }),
      );
    const observation = newCircuitObservation();
    const gateway = createGateway({
      rateLimitRetry: {
        delaysMs: MODEL_RETRY_DELAYS_MS,
        ...(signal ? { signal } : {}),
      },
      profiles: [bound.profile],
      decryptKey: this.options.decryptKey,
      adapter: this.budgetAdapter(
        proof,
        role,
        bound.profile,
        budgetDenied,
        signal,
        undefined,
        observation,
        requestIds,
      ),
    });
    const record = await gateway.generateDecision({
      ...payload,
      ...egressGuards,
      taskId: proof.taskId,
      profileId: bound.profile.id,
      contextVersion: proof.contextVersion,
      role,
      promptVersion: 'auth.ai.1',
      approvedImageIds: [],
      toolSchemas: [],
      timeoutMs: modelCallTimeoutMs(
        payload.purpose,
        bound.profile.reasoningEffort,
      ),
      ...inputTokenAllowance('decide', bound.profile.contextWindowTokens),
      maxOutputTokens: reservedOutputTokens('decide'),
    });
    return this.finish(
      proof,
      budgetDenied,
      record,
      { bound, observation },
      requestIds,
    );
  }

  async complete(
    proof: LeaseProof,
    request: ModelRequest,
    signal?: AbortSignal,
  ): Promise<CallRecord> {
    if (
      request.taskId !== proof.taskId ||
      request.contextVersion !== proof.contextVersion
    )
      throw new StorageError('VALIDATION_ERROR');
    const bound = await this.loadFrozen(
      proof,
      request.purpose,
      undefined,
      request.criterionId,
      request.profileId,
      request.messages,
    );
    const budgetDenied = { current: false };
    const requestIds: string[] = [];
    if (!bound.circuit.allowed)
      return this.finish(
        proof,
        budgetDenied,
        circuitBlockedRecord({
          method: 'complete',
          profile: bound.profile,
          adapterVersion: this.adapterFor(bound.profile).version,
          promptVersion: '1.0',
          role: bound.role,
          purpose: request.purpose,
        }),
      );
    const images = await this.materializeImages(bound);
    const observation = newCircuitObservation();
    const gateway = createGateway({
      rateLimitRetry: {
        delaysMs: MODEL_RETRY_DELAYS_MS,
        ...(signal ? { signal } : {}),
      },
      profiles: [bound.profile],
      decryptKey: this.options.decryptKey,
      resolveArtifact: (artifactId) => images.get(artifactId) ?? null,
      adapter: this.budgetAdapter(
        proof,
        bound.role,
        bound.profile,
        budgetDenied,
        signal,
        modelCallTimeoutMs(request.purpose, bound.profile.reasoningEffort),
        observation,
        requestIds,
      ),
    });
    const record = await gateway.complete(
      {
        ...request,
        maxOutputTokens: reservedOutputTokens(
          request.purpose,
          request.maxOutputTokens,
        ),
      },
      {
        role: bound.role,
        promptVersion: '1.0',
        approvedImageIds: bound.images.map((image) => image.id),
        toolSchemas: roleToolSchemas(bound.role),
        timeoutMs: modelCallTimeoutMs(
          request.purpose,
          bound.profile.reasoningEffort,
        ),
        knownEvidenceIds: bound.evidence,
        ...(bound.criterion ? { criterion: bound.criterion } : {}),
      },
    );
    return this.finish(
      proof,
      budgetDenied,
      record,
      { bound, observation },
      requestIds,
    );
  }
}
export { DECISION_SCHEMA };
