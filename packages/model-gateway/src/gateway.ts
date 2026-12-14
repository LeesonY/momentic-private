import { Ajv } from 'ajv';
import { setTimeout as retryDelay } from 'node:timers/promises';
import formatsPlugin from 'ajv-formats';
import {
  parseContract,
  validateContract,
  modelOutputTokenLimit,
  modelContextTokenLimit,
  validModelTokenBudget,
  type ModelMessage,
  type ModelReasoningEffort,
  type ModelProbeResult,
  type Criterion,
  type ModelRequest,
  type ModelResult,
} from '@localqa/contracts';
import {
  DEFAULT_INPUT_TOKENS,
  FIXTURE,
  REPAIR_MARK,
  type NormalizedCall,
  type ProviderAdapter,
  type ProviderResponse,
  type ProviderOutputMetadata,
  type StructuredOutputMode,
  type WireSchemaDiagnostic,
} from './adapter.js';
import {
  assertHttpsEndpoint,
  imageDataUrl,
  legalImageUrl,
  redactThenSample,
} from './openai.js';
import {
  hideSecret,
  messageText,
  redactMessages,
  redactRequestDiagnostic,
  redactText,
} from './redact.js';
import { isResponsesEndpoint } from './openai-responses.js';
import { combineUsage, estimateTokens, type UsageAttempt } from './usage.js';
import {
  hasPartialProviderOutput,
  isRetryableProviderTransportError,
} from './transport-error.js';

const UPSTREAM_TIMEOUT_RETRY_CEILING_MS = 100_000;
/** A retry needs at least this much of the shared deadline left after its
 * back-off; otherwise the last 503/transport failure is returned as is, so the
 * breaker counts it and the task can be deferred instead of timing out. */
const MIN_RETRY_REMAINING_MS = 10_000;

// Draft-07 is Ajv 8's default. Existing output schemas and DECISION_SCHEMA's
// $ref/$defs compile here; draft 2020-only keywords are not interpreted.
// Formats are ajv-formats 3.0.1 full, the same locked package contracts uses.
// An unknown format name is rejected before any provider send.
const ajv = new Ajv({
  allErrors: true,
  strict: false,
  validateFormats: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
});
formatsPlugin.default(ajv, { mode: 'full' });

const schemaLists = ['allOf', 'anyOf', 'oneOf'] as const;
const schemaMaps = [
  '$defs',
  'definitions',
  'properties',
  'patternProperties',
] as const;
const schemaChildren = [
  'additionalProperties',
  'additionalItems',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
] as const;

/** Format on a schema node only. const/default/examples/enum values are instances. */
function unsupportedFormat(schema: unknown): string | null {
  const pending: unknown[] = [schema];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    if (seen.has(node)) continue;
    seen.add(node);
    const record = node as Record<string, unknown>;
    const format = record['format'];
    if (typeof format === 'string' && !Object.hasOwn(ajv.formats, format)) {
      return format;
    }
    for (const key of schemaLists) {
      const list = record[key];
      if (Array.isArray(list)) pending.push(...list);
    }
    const items = record['items'];
    if (Array.isArray(items)) pending.push(...items);
    else if (items && typeof items === 'object') pending.push(items);
    for (const key of schemaChildren) {
      const child = record[key];
      if (child && typeof child === 'object') pending.push(child);
    }
    for (const key of schemaMaps) {
      const map = record[key];
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      pending.push(...Object.values(map as Record<string, unknown>));
    }
    const dependencies = record['dependencies'];
    if (
      dependencies &&
      typeof dependencies === 'object' &&
      !Array.isArray(dependencies)
    ) {
      for (const child of Object.values(
        dependencies as Record<string, unknown>,
      )) {
        if (child && typeof child === 'object' && !Array.isArray(child)) {
          pending.push(child);
        }
      }
    }
  }
  return null;
}

/** Thrown and returned provider codes stay on the §7 vocabulary. Unknown failures are unavailable, not timeouts. */
function mapProviderCode(code: string): {
  requestResult: string;
  errorCode: string;
} {
  switch (code) {
    case 'TIMEOUT':
    case 'MODEL_TIMEOUT':
      return { requestResult: 'timeout', errorCode: 'MODEL_TIMEOUT' };
    case 'RATE_LIMITED':
      return { requestResult: 'rate_limited', errorCode: 'RATE_LIMITED' };
    case 'USER_CANCELLED':
      return { requestResult: 'unavailable', errorCode: 'USER_CANCELLED' };
    case 'MODEL_NOT_CONFIGURED':
      return {
        requestResult: 'not_configured',
        errorCode: 'MODEL_NOT_CONFIGURED',
      };
    case 'MODEL_BILLING_REQUIRED':
      return {
        requestResult: 'not_configured',
        errorCode: 'MODEL_BILLING_REQUIRED',
      };
    case 'MODEL_OUTPUT_TRUNCATED':
      return {
        requestResult: 'malformed',
        errorCode: 'MODEL_OUTPUT_TRUNCATED',
      };
    case 'VALIDATION_ERROR':
      return { requestResult: 'malformed', errorCode: 'VALIDATION_ERROR' };
    case 'BUDGET_EXCEEDED':
      return { requestResult: 'budget_exceeded', errorCode: 'BUDGET_EXCEEDED' };
    default:
      return { requestResult: 'unavailable', errorCode: 'SERVICE_UNAVAILABLE' };
  }
}

export type AgentRoleName =
  | 'coordinator'
  | 'explorer'
  | 'planner'
  | 'executor'
  | 'reproducer'
  | 'finalizer'
  | 'assertion';

export type Purpose = ModelRequest['purpose'] | 'probe';

export interface GatewayProfile {
  id: string;
  version: number;
  name: string;
  endpoint: string;
  configuredModelId: string;
  kind: 'stub' | 'openai_compatible' | 'anthropic_messages';
  dataBoundary: 'internal' | 'external';
  capabilities: {
    structuredOutput: boolean;
    nativeTools: boolean;
    imageInput: boolean;
  };
  /**
   * How this provider accepts structured output. The shared ModelCapabilities
   * object has no format field; callers that build this profile must set it.
   * Omitted keeps json_schema and does not silently switch formats.
   */
  responseFormat?: StructuredOutputMode;
  /**
   * Persisted probe state. disabled is an admin close and is not probed.
   * Anything else, including omitted or untested, can be probed again.
   */
  status?: 'untested' | 'ready' | 'degraded' | 'disabled';
  /** Per-call output cap from the model profile; omitted uses the default. */
  maxOutputTokens?: number;
  /** Total input + reserved output tokens for this frozen model version. */
  contextWindowTokens?: number;
  /** OpenAI-compatible reasoning_effort; omitted sends none. */
  reasoningEffort?: ModelReasoningEffort;
  encryptedApiKey: string | null;
  approvedFallbackIds: readonly string[];
}
export function capabilityProbeOutputTokenLimit(
  profile: GatewayProfile | undefined,
): number {
  const limit = outputTokenLimit(profile);
  return profile?.kind === 'openai_compatible' &&
    isResponsesEndpoint(profile.endpoint)
    ? Math.min(limit, 512)
    : limit;
}

/** The bound output cap for business calls; capability probes use a bounded sub-cap. */
export function outputTokenLimit(profile: GatewayProfile | undefined): number {
  return modelOutputTokenLimit(profile);
}

export type ResolvedArtifact =
  | { readonly mediaType: string; readonly bytes: Uint8Array }
  | { readonly url: string };

export interface CallInput {
  taskId: string;
  profileId: string;
  contextVersion: number;
  role: AgentRoleName;
  promptVersion: string;
  purpose: Purpose;
  messages: readonly ModelMessage[];
  approvedImageIds: readonly string[];
  toolSchemas: readonly { name: string; parameters: Record<string, unknown> }[];
  outputSchema: Record<string, unknown>;
  timeoutMs: number;
  /** Optional caller ceiling; the profile's outputTokenLimit always applies. */
  maxOutputTokens?: number;
  maxInputTokens?: number;
  fallbackProfileId?: string;
  knownEvidenceIds?: readonly string[];
  /**
   * Concrete credential values the caller already holds. The gateway removes
   * them verbatim, in addition to the syntax and token layers, so no path can
   * forward an auth secret to a provider.
   */
  sensitiveValues?: readonly string[];
  /**
   * Stored criterion for purpose assert. Only a canonical Criterion is sent.
   * Free-form messages are not an expectedValue source.
   */
  criterion?: {
    id: string;
    kind: string;
    description?: string;
    sourceKind?: Criterion['sourceKind'];
    sourceRef?: string;
    locator?: Criterion['locator'];
    expectedValue?: Criterion['expectedValue'];
  };
}

export interface Assessment {
  verdictStatus: 'passed' | 'issue_found' | 'blocked' | 'inconclusive';
  reasonCode: string;
  criterionId: string | null;
  acceptedEvidenceRefs: string[];
  criterionResult: 'passed' | 'failed' | 'not_evaluated' | 'unknown' | null;
}

export interface OutputShapeDiagnostic {
  lengthBucket:
    'empty' | '1-64' | '65-256' | '257-1024' | '1025-4096' | '4097+';
  containsCodeFence: boolean;
  hasOpeningBrace: boolean;
  hasClosingBrace: boolean;
  finishReason: ProviderOutputMetadata['finishReason'];
  contentChannel: ProviderOutputMetadata['contentChannel'];
  toolCallCount: ProviderOutputMetadata['toolCallCount'];
}

export interface CallRecord {
  method:
    'capabilityProbe' | 'generateDecision' | 'evaluateCriterion' | 'complete';
  profileId: string;
  profileVersion: number | null;
  modelId: string | null;
  reportedModelId: string | null;
  adapterVersion: string;
  promptVersion: string;
  role: string;
  purpose: string;
  latencyMs: number;
  requestResult: string;
  usageSource: 'reported' | 'estimated' | 'mixed' | 'unknown';
  inputTokens: number | null;
  outputTokens: number | null;
  requests: number;
  fallbackUsed: boolean;
  fallbackDenied: boolean;
  repairCount: number;
  providerCalls: number;
  authorization: 'set' | 'unset';
  rawOutput: string;
  outboundRedacted: string;
  /** Fixed diagnostics from adapter build, not provider or model data. */
  wireSchemaDiagnostics?: readonly WireSchemaDiagnostic[];
  data: unknown;
  errorCode: string | null;
  /**
   * HTTP status when the provider refused the request (non-2xx) and so
   * produced no output. Lets callers say "the service rejected the request"
   * instead of "the model output was malformed".
   */
  providerStatus?: number;
  /** Partial model output must never trigger another automatic attempt. */
  receivedContent?: boolean;
  /** The configured provider retry slots were consumed before this error. */
  providerRetriesExhausted?: boolean;
  /** Safe source classification for explicit upstream error envelopes. */
  providerFailureSource?:
    'http' | 'upstream_error' | 'invalid_stream' | 'transport';
  /** Allowlisted classification only. No schema field/value or response text. */
  validationFailureKind?:
    'invalid_json' | 'schema_mismatch' | 'tool_contract_mismatch';
  /** Fixed response categories only; never model text or private data. */
  outputShapeTrace?: Array<
    | 'empty'
    | 'json_object_start'
    | 'json_object_unclosed'
    | 'json_object_balanced_invalid'
    | 'json_array_start'
    | 'code_fence_start'
    | 'markup_start'
    | 'other_text'
  >;
  /** Where the first failed validation broke the frozen schema: output
   * locations in schema vocabulary (indexes and undeclared keys as `*`), AJV
   * keyword and a missing property name. Never values, response text or
   * extra-property names. At most six entries per call. */
  schemaErrorTrace?: string[];
  /** Safe response-shape metadata only; never response content or field values. */
  outputShapeDiagnostics?: OutputShapeDiagnostic[];
  assessment: Assessment | null;
  attemptedModelIds: string[];
}

export interface Gateway {
  capabilityProbe(profileId: string, timeoutMs?: number): Promise<CallRecord>;
  generateDecision(input: CallInput): Promise<CallRecord>;
  evaluateCriterion(input: CallInput): Promise<CallRecord>;
  complete(
    body: unknown,
    input: Omit<
      CallInput,
      | 'purpose'
      | 'outputSchema'
      | 'messages'
      | 'maxOutputTokens'
      | 'taskId'
      | 'profileId'
      | 'contextVersion'
    > & {
      taskId?: string;
    },
  ): Promise<CallRecord>;
}

/** Canonical Criterion only. Missing required parts are not filled from messages. */
function canonicalCriterion(value: CallInput['criterion']): Criterion | null {
  if (!value) return null;
  const candidate: Record<string, unknown> = {
    id: value.id,
    kind: value.kind,
    description: value.description,
    sourceKind: value.sourceKind,
    sourceRef: value.sourceRef,
  };
  if (value.locator !== undefined) candidate['locator'] = value.locator;
  if (value.expectedValue !== undefined)
    candidate['expectedValue'] = value.expectedValue;
  const checked = validateContract('Criterion', candidate);
  return checked.success ? checked.data : null;
}

/** Caller-facing assert judgment. Provider JSON is not this object. */
function publishedCriterionResult(assessment: Assessment): unknown | null {
  if (!assessment.criterionId || !assessment.criterionResult) return null;
  const checked = validateContract('CriterionResult', {
    criterionId: assessment.criterionId,
    result: assessment.criterionResult,
    reason: assessment.reasonCode.slice(0, 2000),
    evidenceRefs: assessment.acceptedEvidenceRefs,
  });
  return checked.success ? checked.data : null;
}

export function assessCriterionOutput(input: {
  data: unknown;
  expectedCriterionId: string;
  knownEvidenceIds: readonly string[];
  criterionKind: string;
  imageInput: boolean;
  /** Visual pass requires an image URL in the provider body, not a capability flag. */
  imageTransmitted?: boolean;
}): Assessment {
  const known = new Set(input.knownEvidenceIds);
  const blank = (
    reasonCode: string,
    verdictStatus: Assessment['verdictStatus'],
  ): Assessment => ({
    verdictStatus,
    reasonCode,
    criterionId: input.expectedCriterionId,
    acceptedEvidenceRefs: [],
    criterionResult: 'not_evaluated',
  });
  if (input.criterionKind === 'visual' && !input.imageInput) {
    return blank('MODEL_CAPABILITY_MISSING', 'blocked');
  }
  if (input.criterionKind === 'visual' && input.imageTransmitted === false) {
    return blank('NO_OBSERVATION_REF', 'inconclusive');
  }
  if (
    !input.data ||
    typeof input.data !== 'object' ||
    Array.isArray(input.data)
  ) {
    return blank('NO_OBSERVATION_REF', 'inconclusive');
  }
  const row = input.data as Record<string, unknown>;
  if (row['criterionId'] !== input.expectedCriterionId) {
    return blank('CRITERION_MISMATCH', 'inconclusive');
  }
  const refs = Array.isArray(row['evidenceRefs'])
    ? row['evidenceRefs'].filter(
        (item): item is string => typeof item === 'string',
      )
    : [];
  if (refs.length === 0) return blank('NO_OBSERVATION_REF', 'inconclusive');
  if (refs.some((id) => !known.has(id)))
    return blank('FAKE_EVIDENCE', 'inconclusive');
  const result = row['result'];
  if (
    result !== 'passed' &&
    result !== 'failed' &&
    result !== 'not_evaluated' &&
    result !== 'unknown'
  ) {
    return blank('MALFORMED_JUDGMENT', 'inconclusive');
  }
  const verdictStatus =
    result === 'passed'
      ? 'passed'
      : result === 'failed'
        ? 'issue_found'
        : 'inconclusive';
  return {
    verdictStatus,
    reasonCode: verdictStatus === 'inconclusive' ? 'NO_DECISION' : 'OBSERVED',
    criterionId: input.expectedCriterionId,
    acceptedEvidenceRefs: refs,
    criterionResult: result,
  };
}

function failure(
  partial: Partial<CallRecord> &
    Pick<CallRecord, 'method' | 'requestResult' | 'errorCode'>,
): CallRecord {
  return {
    profileId: partial.profileId ?? '',
    profileVersion: partial.profileVersion ?? null,
    modelId: partial.modelId ?? null,
    reportedModelId: null,
    adapterVersion: partial.adapterVersion ?? '',
    promptVersion: partial.promptVersion ?? '',
    role: partial.role ?? '',
    purpose: partial.purpose ?? '',
    latencyMs: partial.latencyMs ?? 0,
    usageSource: partial.usageSource ?? 'unknown',
    inputTokens: partial.inputTokens === undefined ? null : partial.inputTokens,
    outputTokens:
      partial.outputTokens === undefined ? null : partial.outputTokens,
    requests: partial.requests ?? 0,
    fallbackUsed: false,
    fallbackDenied: partial.fallbackDenied ?? false,
    repairCount: 0,
    providerCalls: partial.providerCalls ?? 0,
    authorization: 'unset',
    rawOutput: partial.rawOutput ?? '',
    outboundRedacted: partial.outboundRedacted ?? '',
    data: null,
    assessment: partial.assessment ?? null,
    attemptedModelIds: partial.attemptedModelIds ?? [],
    method: partial.method,
    requestResult: partial.requestResult,
    errorCode: partial.errorCode,
  };
}

export function selectStructuredOutput(
  profile: GatewayProfile,
): StructuredOutputMode | 'unsupported' {
  // Stored caps start false. That is unverified, not a completed negative probe.
  if (profile.status === 'untested') {
    return profile.responseFormat ?? 'json_schema';
  }
  const mode = profile.responseFormat;
  if (mode === 'json_schema' || mode === 'json_object') {
    return profile.capabilities.structuredOutput ? mode : 'unsupported';
  }
  if (mode === 'native_tools') {
    return profile.capabilities.nativeTools ? mode : 'unsupported';
  }
  if (profile.capabilities.structuredOutput) return 'json_schema';
  if (profile.capabilities.nativeTools) return 'native_tools';
  return 'unsupported';
}

/**
 * Extracts a safe step note from assistant text accompanying native tool_calls.
 * Some models echo a JSON decision object in `message.content` alongside
 * `tool_calls`; parse the full trimmed content before truncating so long valid
 * JSON (>1000 chars) never falls back to leaking raw JSON into `steps.thought`.
 */
function extractNativeToolCallNote(content: unknown): string | null {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) return trimmed.slice(0, 1000);
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const note = (parsed as { note?: unknown }).note;
      if (typeof note === 'string') {
        const cleaned = note.trim().slice(0, 1000);
        return cleaned || null;
      }
    }
    return null;
  } catch {
    return trimmed.slice(0, 1000);
  }
}

/** Chat-completion envelopes are not the decision. Bare JSON is left as-is. */
export function unwrapProviderOutput(raw: string): string {
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return raw;
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return raw;
  const message = (
    choices[0] as {
      message?: { content?: unknown; tool_calls?: unknown };
    }
  ).message;
  if (!message || typeof message !== 'object') return raw;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const toolCalls = [];
    for (const call of message.tool_calls) {
      const fn = (
        call as { function?: { name?: unknown; arguments?: unknown } }
      ).function;
      if (
        !fn ||
        typeof fn.name !== 'string' ||
        typeof fn.arguments !== 'string'
      ) {
        return raw;
      }
      try {
        toolCalls.push({
          name: fn.name,
          args: JSON.parse(fn.arguments) as unknown,
        });
      } catch {
        return raw;
      }
    }
    // Native tool calls carry no decision object. The assistant's own text is
    // the only place a note can come from, so keep it as the annotation (the
    // gateway would otherwise store `note: null` for every native-tools step).
    const note = extractNativeToolCallNote(message.content);
    return JSON.stringify({
      ...(note ? { note } : {}),
      toolCalls,
      done: false,
    });
  }
  return typeof message.content === 'string' ? message.content : raw;
}

function toolCallsOf(value: unknown): unknown[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const row = value as { toolCalls?: unknown };
  return Array.isArray(row.toolCalls) ? row.toolCalls : [];
}

function toolCallsMatchContract(value: unknown): boolean {
  return toolCallsOf(value).every(
    (call) => validateContract('ToolCall', call).success,
  );
}

/** The provider body must contain each resolved image URL. Artifact ids are not images. */
function transmittedImage(
  body: unknown,
  imageUrls: Readonly<Record<string, string>>,
): boolean {
  const urls = Object.values(imageUrls).filter((url) => legalImageUrl(url));
  if (urls.length === 0) return false;
  let serialized = '';
  try {
    serialized = JSON.stringify(body);
  } catch {
    return false;
  }
  return urls.every((url) => serialized.includes(url));
}

export function createGateway(options: {
  profiles: readonly GatewayProfile[];
  decryptKey: (profileId: string, ciphertext: string) => string;
  adapter: ProviderAdapter;
  /** Backward-compatible delays for HTTP 429 and safe transient upstream retries. */
  rateLimitRetry?: { delaysMs: readonly number[]; signal?: AbortSignal };
  /**
   * Turns an approved artifact id into bytes or an https URL.
   * Absent means an approved image cannot be sent.
   */
  resolveArtifact?: (
    artifactId: string,
  ) => Promise<ResolvedArtifact | null> | ResolvedArtifact | null;
}): Gateway {
  const profiles = new Map(
    options.profiles.map((profile) => [profile.id, profile]),
  );

  async function run(
    method: CallRecord['method'],
    input: CallInput,
  ): Promise<CallRecord> {
    const started = Date.now();
    const primary = profiles.get(input.profileId);
    if (!primary) {
      return failure({
        method,
        profileId: input.profileId,
        promptVersion: input.promptVersion,
        role: input.role,
        purpose: input.purpose,
        requestResult: 'not_configured',
        errorCode: 'MODEL_NOT_CONFIGURED',
        latencyMs: Date.now() - started,
      });
    }
    const fallbackId = input.fallbackProfileId;
    const fallback = fallbackId ? profiles.get(fallbackId) : undefined;
    const fallbackAllowed = Boolean(
      fallbackId &&
      primary.approvedFallbackIds.includes(fallbackId) &&
      fallback,
    );
    const fallbackDenied = Boolean(fallbackId) && !fallbackAllowed;
    const queue = [primary];
    if (fallbackAllowed && fallback) queue.push(fallback);

    let usedFallback = false;
    let last: CallRecord | null = null;
    let schemaDiagnostics: Map<string, WireSchemaDiagnostic> | undefined;
    for (const [index, profile] of queue.entries()) {
      if (index > 0) usedFallback = true;
      const record = await callProfile(method, input, profile, started);
      for (const diagnostic of record.wireSchemaDiagnostics ?? []) {
        schemaDiagnostics ??= new Map();
        schemaDiagnostics.set(
          `${diagnostic.target}:${diagnostic.toolIndex ?? ''}`,
          diagnostic,
        );
      }
      record.fallbackUsed = usedFallback;
      record.fallbackDenied = fallbackDenied;
      record.attemptedModelIds = queue
        .slice(0, index + 1)
        .map((item) => item.configuredModelId);
      if (last && last.requests > 0) {
        // An approved fallback shares the original deadline and cost record.
        if (record.requests === 0) {
          record.inputTokens = last.inputTokens;
          record.outputTokens = last.outputTokens;
          record.usageSource = last.usageSource;
        } else {
          for (const key of ['inputTokens', 'outputTokens'] as const) {
            const previous = last[key];
            const current = record[key];
            record[key] =
              previous === null || current === null ? null : previous + current;
          }
          if (record.usageSource !== last.usageSource)
            record.usageSource = 'mixed';
        }
        record.requests += last.requests;
        record.providerCalls += last.providerCalls;
      }
      last = record;
      const retryable =
        !record.receivedContent &&
        (record.requestResult === 'rate_limited' ||
          record.requestResult === 'timeout');
      if (!retryable || index === queue.length - 1) break;
    }
    if (last && schemaDiagnostics?.size) {
      // Deduplicate the same schema across profiles and retain diagnostics
      // from the primary even if the selected fallback uses json_object.
      const diagnostics = [...schemaDiagnostics.values()];
      last.wireSchemaDiagnostics = diagnostics;
      console.warn(
        JSON.stringify({
          event: 'model.wire_schema.inline_skipped',
          taskId: input.taskId,
          profileId: primary.id,
          diagnostics,
        }),
      );
    }
    return (
      last ??
      failure({
        method,
        requestResult: 'not_configured',
        errorCode: 'MODEL_NOT_CONFIGURED',
      })
    );
  }

  async function callProfile(
    method: CallRecord['method'],
    input: CallInput,
    profile: GatewayProfile,
    started: number,
  ): Promise<CallRecord> {
    if (profile.kind !== options.adapter.kind) {
      return failure({
        method,
        profileId: profile.id,
        profileVersion: profile.version,
        modelId: profile.configuredModelId,
        adapterVersion: options.adapter.version,
        promptVersion: input.promptVersion,
        role: input.role,
        purpose: input.purpose,
        requestResult: 'not_configured',
        errorCode: 'MODEL_NOT_CONFIGURED',
        latencyMs: Date.now() - started,
      });
    }
    if (
      profile.kind === 'openai_compatible' ||
      profile.kind === 'anthropic_messages'
    ) {
      try {
        assertHttpsEndpoint(profile.endpoint, profile.dataBoundary);
      } catch {
        return failure({
          method,
          profileId: profile.id,
          profileVersion: profile.version,
          modelId: profile.configuredModelId,
          adapterVersion: options.adapter.version,
          promptVersion: input.promptVersion,
          role: input.role,
          purpose: input.purpose,
          requestResult: 'not_configured',
          errorCode: 'MODEL_NOT_CONFIGURED',
          latencyMs: Date.now() - started,
        });
      }
    }
    let apiKey = '';
    if (profile.encryptedApiKey === null) {
      if (profile.kind !== 'stub') {
        return failure({
          method,
          profileId: profile.id,
          profileVersion: profile.version,
          modelId: profile.configuredModelId,
          adapterVersion: options.adapter.version,
          promptVersion: input.promptVersion,
          role: input.role,
          purpose: input.purpose,
          requestResult: 'not_configured',
          errorCode: 'MODEL_NOT_CONFIGURED',
          latencyMs: Date.now() - started,
        });
      }
    } else {
      apiKey = options.decryptKey(profile.id, profile.encryptedApiKey);
      if (!apiKey) {
        return failure({
          method,
          profileId: profile.id,
          profileVersion: profile.version,
          modelId: profile.configuredModelId,
          adapterVersion: options.adapter.version,
          promptVersion: input.promptVersion,
          role: input.role,
          purpose: input.purpose,
          requestResult: 'not_configured',
          errorCode: 'MODEL_NOT_CONFIGURED',
          latencyMs: Date.now() - started,
        });
      }
    }

    // Concrete credentials the caller already holds (registered auth material)
    // are removed verbatim as well, so a secret that appears with no key cannot
    // pass the syntax layers.
    const redacted = redactMessages(
      input.messages,
      input.approvedImageIds,
      input.sensitiveValues ?? [],
    );
    if (redacted.droppedImageIds.length > 0) {
      return failure({
        method,
        profileId: profile.id,
        profileVersion: profile.version,
        modelId: profile.configuredModelId,
        adapterVersion: options.adapter.version,
        promptVersion: input.promptVersion,
        role: input.role,
        purpose: input.purpose,
        requestResult: 'not_configured',
        errorCode: 'MODEL_NOT_CONFIGURED',
        latencyMs: Date.now() - started,
        providerCalls: 0,
      });
    }
    if (!validModelTokenBudget(profile))
      return failure({
        method,
        profileId: profile.id,
        profileVersion: profile.version,
        modelId: profile.configuredModelId,
        adapterVersion: options.adapter.version,
        promptVersion: input.promptVersion,
        role: input.role,
        purpose: input.purpose,
        requestResult: 'not_configured',
        errorCode: 'VALIDATION_ERROR',
        providerCalls: 0,
        latencyMs: Date.now() - started,
      });
    const limit = outputTokenLimit(profile);
    const maxOutput =
      input.maxOutputTokens === undefined
        ? limit
        : Math.min(input.maxOutputTokens, limit);
    const contextInput = modelContextTokenLimit(profile) - maxOutput;
    const maxInput =
      profile.contextWindowTokens === undefined
        ? (input.maxInputTokens ?? DEFAULT_INPUT_TOKENS)
        : Math.min(input.maxInputTokens ?? contextInput, contextInput);
    let messages = redacted.messages;
    // Preserve the instruction and newest task. A small configured window must
    // fail explicitly instead of silently removing the request being tested.
    const pinned = new Set([messages[0], messages.at(-1)]);
    // An agent loop opens with its task (assignment, policy, first page) and
    // continues with tool results. Drop the oldest tool results first and the
    // opening task only when nothing else is left, so a trimmed agent still
    // knows what it was asked to do.
    const opening =
      messages[1]?.role === 'user' &&
      messages.slice(2).some((message) => message.role === 'tool')
        ? messages[1]
        : undefined;
    const dropHistory = (current: typeof messages) => {
      let index = current.findIndex(
        (message) => !pinned.has(message) && message !== opening,
      );
      if (index < 0)
        index = current.findIndex((message) => !pinned.has(message));
      return index < 0 ? null : current.filter((_, i) => i !== index);
    };
    let inputEstimate = estimateTokens(JSON.stringify(messages)) ?? 1;
    const trimConfiguredHistory = () => {
      if (profile.contextWindowTokens === undefined) return;
      while (inputEstimate > maxInput) {
        const next = dropHistory(messages);
        if (!next) break;
        messages = next;
        inputEstimate = estimateTokens(JSON.stringify(messages)) ?? 1;
      }
    };
    while (inputEstimate > maxInput && messages.length > 1) {
      if (profile.contextWindowTokens !== undefined) {
        const next = dropHistory(messages);
        if (!next) break;
        messages = next;
      } else {
        const system = messages[0];
        messages = [system!, ...messages.slice(2)];
      }
      inputEstimate = estimateTokens(JSON.stringify(messages)) ?? 1;
    }
    if (input.purpose === 'assert') {
      const frozen = canonicalCriterion(input.criterion);
      if (frozen) {
        const message = messageFromText(
          'user',
          `frozenCriterion ${JSON.stringify(frozen)}`,
        );
        pinned.add(message);
        messages = [...messages, message];
        inputEstimate = estimateTokens(JSON.stringify(messages)) ?? 1;
        trimConfiguredHistory();
      }
    }
    if (inputEstimate > maxInput || messages.length === 0) {
      return failure({
        method,
        profileId: profile.id,
        profileVersion: profile.version,
        modelId: profile.configuredModelId,
        adapterVersion: options.adapter.version,
        promptVersion: input.promptVersion,
        role: input.role,
        purpose: input.purpose,
        requestResult: 'budget_exceeded',
        errorCode: 'BUDGET_EXCEEDED',
        usageSource: 'estimated',
        inputTokens: inputEstimate,
        outputTokens: null,
        requests: 0,
        latencyMs: Date.now() - started,
      });
    }

    const outputMode =
      input.purpose === 'probe' && profile.status !== 'disabled'
        ? (profile.responseFormat ?? 'json_schema')
        : selectStructuredOutput(profile);
    if (outputMode === 'json_object' && input.purpose !== 'probe') {
      const message = messageFromText('user', jsonObjectConstraint(input));
      pinned.add(message);
      messages = [...messages, message];
      inputEstimate = estimateTokens(JSON.stringify(messages)) ?? 1;
      trimConfiguredHistory();
      if (inputEstimate > maxInput) {
        return failure({
          method,
          profileId: profile.id,
          profileVersion: profile.version,
          modelId: profile.configuredModelId,
          adapterVersion: options.adapter.version,
          promptVersion: input.promptVersion,
          role: input.role,
          purpose: input.purpose,
          requestResult: 'budget_exceeded',
          errorCode: 'BUDGET_EXCEEDED',
          usageSource: 'estimated',
          inputTokens: inputEstimate,
          outputTokens: null,
          requests: 0,
          latencyMs: Date.now() - started,
        });
      }
    }

    let validator: ReturnType<typeof ajv.compile> | null = null;
    if (input.purpose !== 'probe') {
      try {
        const missing = unsupportedFormat(input.outputSchema);
        if (missing) throw new Error(`unsupported format ${missing}`);
        validator = ajv.compile(input.outputSchema);
      } catch {
        return failure({
          method,
          profileId: profile.id,
          profileVersion: profile.version,
          modelId: profile.configuredModelId,
          requestResult: 'malformed',
          errorCode: 'VALIDATION_ERROR',
          adapterVersion: options.adapter.version,
          promptVersion: input.promptVersion,
          role: input.role,
          purpose: input.purpose,
          latencyMs: Date.now() - started,
        });
      }
    }

    const imageIds: string[] = [];
    for (const message of messages) {
      for (const part of message.content) {
        if (part.type === 'image') imageIds.push(part.artifactId);
      }
    }
    const visual =
      input.purpose === 'assert' && input.criterion?.kind === 'visual';
    const preflight = (
      requestResult: string,
      errorCode: string,
      extra: Partial<CallRecord> = {},
    ): CallRecord =>
      failure({
        method,
        profileId: profile.id,
        profileVersion: profile.version,
        modelId: profile.configuredModelId,
        adapterVersion: options.adapter.version,
        promptVersion: input.promptVersion,
        role: input.role,
        purpose: input.purpose,
        requestResult,
        errorCode,
        latencyMs: Date.now() - started,
        providerCalls: 0,
        ...extra,
      });
    if (
      outputMode === 'unsupported' &&
      (input.purpose === 'decide' || input.purpose === 'assert')
    ) {
      return preflight('capability_missing', 'MODEL_CAPABILITY_MISSING', {
        assessment: visual
          ? assessCriterionOutput({
              data: null,
              expectedCriterionId: input.criterion?.id ?? FIXTURE.criterionId,
              knownEvidenceIds: input.knownEvidenceIds ?? [],
              criterionKind: 'visual',
              imageInput: false,
            })
          : null,
      });
    }
    if (visual && (!profile.capabilities.imageInput || imageIds.length === 0)) {
      return preflight('capability_missing', 'MODEL_CAPABILITY_MISSING', {
        assessment: assessCriterionOutput({
          data: null,
          expectedCriterionId: input.criterion?.id ?? FIXTURE.criterionId,
          knownEvidenceIds: input.knownEvidenceIds ?? [],
          criterionKind: 'visual',
          imageInput: false,
        }),
      });
    }
    const imageUrls: Record<string, string> = {};
    let imageTokenEstimate = 0;
    if (imageIds.length > 0) {
      if (!profile.capabilities.imageInput) {
        return preflight('capability_missing', 'MODEL_CAPABILITY_MISSING');
      }
      if (!options.resolveArtifact) {
        return preflight('not_configured', 'MODEL_NOT_CONFIGURED');
      }
      for (const artifactId of imageIds) {
        let asset: ResolvedArtifact | null;
        try {
          asset = await options.resolveArtifact(artifactId);
        } catch {
          return preflight('unavailable', 'SERVICE_UNAVAILABLE');
        }
        const url =
          asset && 'bytes' in asset
            ? (imageDataUrl(asset.mediaType, asset.bytes) ?? '')
            : (asset?.url ?? '');
        if (!legalImageUrl(url)) {
          return preflight('not_configured', 'MODEL_NOT_CONFIGURED');
        }
        imageUrls[artifactId] = url;
      }
      imageTokenEstimate =
        estimateTokens(Object.values(imageUrls).join('')) ?? 0;
      if (inputEstimate + imageTokenEstimate > maxInput) {
        return preflight('budget_exceeded', 'BUDGET_EXCEEDED', {
          usageSource: 'estimated',
          inputTokens: inputEstimate + imageTokenEstimate,
          outputTokens: null,
        });
      }
    }

    const attempts: UsageAttempt[] = [];
    const raws: string[] = [];
    const outbound: string[] = [];
    let wireSchemaDiagnostics: readonly WireSchemaDiagnostic[] | undefined;
    let providerCalls = 0;
    let attemptInputTokens = inputEstimate;
    let repairCount = 0;
    const delays = (options.rateLimitRetry?.delaysMs ?? []).slice(0, 2);
    let rateLimitRetries = 0;
    const outputShapeTrace: NonNullable<CallRecord['outputShapeTrace']> = [];
    const outputShapeDiagnostics: OutputShapeDiagnostic[] = [];
    const schemaErrorTrace: string[] = [];
    let visualTransmitted = false;
    let reportedModelId: string | null = null;

    const sendOnce = async (
      current: readonly ModelMessage[],
    ): Promise<ProviderResponse> => {
      let normalized: NormalizedCall = {
        endpoint: profile.endpoint,
        dataBoundary: profile.dataBoundary,
        model: profile.configuredModelId,
        purpose: input.purpose,
        messages: current,
        outputSchema: input.outputSchema,
        tools: input.toolSchemas,
        maxOutputTokens: maxOutput,
        ...(outputMode === 'unsupported' ? {} : { responseFormat: outputMode }),
        ...(profile.reasoningEffort
          ? { reasoningEffort: profile.reasoningEffort }
          : {}),
        imageUrls,
      };
      let built = options.adapter.build(normalized);
      // The schema is independent of history, format repairs and rate-limit
      // retries. Keep the first build's notes for this profile.
      if (!wireSchemaDiagnostics && built.wireSchemaDiagnostics?.length)
        wireSchemaDiagnostics = built.wireSchemaDiagnostics;
      if (
        profile.contextWindowTokens !== undefined ||
        built.estimatedInputTokens !== undefined
      ) {
        let currentMessages = [...current];
        // The wire payload includes schema/tool definitions and resolved images.
        // Check every provider request, including repair and rate-limit retries.
        while (
          (built.estimatedInputTokens ??
            estimateTokens(JSON.stringify(built.body)) ??
            1) > maxInput
        ) {
          const next = dropHistory(currentMessages);
          if (!next)
            throw Object.assign(new Error('MODEL_CONTEXT_EXCEEDED'), {
              code: 'BUDGET_EXCEEDED',
            });
          currentMessages = next;
          normalized = { ...normalized, messages: currentMessages };
          built = options.adapter.build(normalized);
        }
      }
      if (visual && !transmittedImage(built.body, imageUrls)) {
        throw Object.assign(new Error('VISUAL_IMAGE_ABSENT'), {
          code: 'VISUAL_IMAGE_ABSENT',
        });
      }
      if (visual) visualTransmitted = true;
      // Keep the safe diagnostic separate from the body serialized by send().
      const controller = new AbortController();
      const timeout = input.timeoutMs - (Date.now() - started);
      if (timeout <= 0)
        throw Object.assign(new Error('MODEL_TIMEOUT'), {
          code: 'MODEL_TIMEOUT',
        });
      const callerSignal = options.rateLimitRetry?.signal;
      if (callerSignal?.aborted)
        throw Object.assign(new Error('USER_CANCELLED'), {
          code: 'USER_CANCELLED',
        });
      const sendSignal = callerSignal
        ? AbortSignal.any([controller.signal, callerSignal])
        : controller.signal;
      outbound.push(
        redactRequestDiagnostic(built.body, [
          apiKey,
          ...(input.sensitiveValues ?? []),
        ]),
      );
      attemptInputTokens =
        built.estimatedInputTokens ??
        estimateTokens(JSON.stringify(current)) ??
        inputEstimate;
      providerCalls += 1;
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await options.adapter.send(
          {
            model: profile.configuredModelId,
            endpoint: built.endpoint,
            body: built.body,
            apiKey,
          },
          sendSignal,
        );
        if (callerSignal?.aborted)
          throw Object.assign(new Error('USER_CANCELLED'), {
            code: 'USER_CANCELLED',
            ...(response.receivedContent ? { receivedContent: true } : {}),
          });
        return response;
      } catch (error) {
        if (callerSignal?.aborted || controller.signal.aborted) {
          const code = callerSignal?.aborted
            ? 'USER_CANCELLED'
            : 'MODEL_TIMEOUT';
          throw Object.assign(new Error(code), {
            code,
            ...(hasPartialProviderOutput(error)
              ? { receivedContent: true }
              : {}),
          });
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };

    const finish = (
      requestResult: string,
      errorCode: string | null,
      data: unknown,
      assessment: Assessment | null,
      validationFailureKind?: CallRecord['validationFailureKind'],
    ): CallRecord => {
      const usage = combineUsage(attempts);
      const rawOutput = hideSecret(raws.join('\n'), apiKey);
      return {
        method,
        profileId: profile.id,
        profileVersion: profile.version,
        modelId: profile.configuredModelId,
        reportedModelId,
        adapterVersion: options.adapter.version,
        promptVersion: input.promptVersion,
        role: input.role,
        purpose: input.purpose,
        latencyMs: Date.now() - started,
        requestResult,
        usageSource: usage.usageSource,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        requests: usage.requests,
        fallbackUsed: false,
        fallbackDenied: false,
        repairCount,
        providerCalls,
        authorization: apiKey ? 'set' : 'unset',
        rawOutput,
        outboundRedacted: outbound.join('\n'),
        ...(wireSchemaDiagnostics ? { wireSchemaDiagnostics } : {}),
        data,
        errorCode,
        ...(validationFailureKind ? { validationFailureKind } : {}),
        ...(requestResult === 'malformed' && outputShapeTrace.length > 0
          ? { outputShapeTrace: [...outputShapeTrace] }
          : {}),
        ...(outputShapeDiagnostics.length > 0
          ? { outputShapeDiagnostics: [...outputShapeDiagnostics] }
          : {}),
        ...(schemaErrorTrace.length > 0
          ? { schemaErrorTrace: schemaErrorTrace.slice(0, 6) }
          : {}),
        assessment,
        attemptedModelIds: [profile.configuredModelId],
      };
    };

    const noteUsage = (response: ProviderResponse, rawEnvelope: string) => {
      // Redact a complete upstream error before sampling; a success adapter
      // may explicitly supply a safe summary or opt out with an empty one.
      // The raw envelope is the default, not a replacement for that choice.
      const sample =
        response.errorCode && rawEnvelope
          ? redactThenSample(rawEnvelope, apiKey)
          : response.logSample !== undefined
            ? redactText(response.logSample, [apiKey])
            : redactThenSample(rawEnvelope, apiKey);
      raws.push(sample);
      reportedModelId = response.reportedModelId;
      if (response.usage) {
        attempts.push({
          source: 'reported',
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
        });
        return;
      }
      if (response.httpStatus >= 400 || response.errorCode) {
        attempts.push({
          source: 'estimated',
          inputTokens: attemptInputTokens,
          // An upstream error envelope is diagnostic, not generated output.
          outputTokens: null,
        });
        return;
      }
      attempts.push({
        source: 'estimated',
        inputTokens: attemptInputTokens,
        outputTokens: estimateTokens(hideSecret(response.raw, apiKey)),
      });
    };

    const stopForProvider = (response: ProviderResponse): CallRecord | null => {
      if (response.errorCode === 'IMAGE_UNSUPPORTED') {
        const assessment =
          input.purpose === 'assert'
            ? assessCriterionOutput({
                data: null,
                expectedCriterionId: input.criterion?.id ?? FIXTURE.criterionId,
                knownEvidenceIds: input.knownEvidenceIds ?? [],
                criterionKind: input.criterion?.kind ?? 'visual',
                imageInput: false,
              })
            : null;
        return finish(
          'capability_missing',
          'MODEL_CAPABILITY_MISSING',
          null,
          assessment,
        );
      }
      if (!response.errorCode) return null;
      const outcome = mapProviderCode(response.errorCode);
      const record = finish(
        outcome.requestResult,
        outcome.errorCode,
        null,
        null,
      );
      const providerStatus =
        response.providerStatus ??
        (response.httpStatus >= 400 ? response.httpStatus : undefined);
      return {
        ...record,
        ...(providerStatus === undefined ? {} : { providerStatus }),
        ...(response.receivedContent ? { receivedContent: true } : {}),
        ...(rateLimitRetries > 0 && rateLimitRetries === delays.length
          ? { providerRetriesExhausted: true }
          : {}),
        ...(response.failureSource
          ? { providerFailureSource: response.failureSource }
          : {}),
      };
    };

    const present = (response: ProviderResponse): ProviderResponse =>
      response.errorCode
        ? response
        : { ...response, raw: unwrapProviderOutput(response.raw) };
    const sendWithUsage = async (current: readonly ModelMessage[]) => {
      type SendOutcome =
        | { response: ProviderResponse; elapsedMs: number }
        | { transportError: unknown; elapsedMs: number };
      const attempt = async (): Promise<SendOutcome> => {
        const attemptStarted = Date.now();
        try {
          const received = await sendOnce(current);
          const response = present(received);
          noteUsage(response, received.raw);
          return { response, elapsedMs: Date.now() - attemptStarted };
        } catch (error) {
          if (!isRetryableProviderTransportError(error)) throw error;
          attempts.push({
            source: 'estimated',
            inputTokens: attemptInputTokens,
            // No response means output usage cannot be known or estimated.
            outputTokens: null,
          });
          return {
            transportError: error,
            elapsedMs: Date.now() - attemptStarted,
          };
        }
      };
      const retryableResponse = (response: ProviderResponse) => {
        if (response.receivedContent === true) return false;
        const status = response.providerStatus ?? response.httpStatus;
        return (
          (status === 429 && response.errorCode === 'RATE_LIMITED') ||
          ([502, 503, 504].includes(status) &&
            response.errorCode === 'SERVICE_UNAVAILABLE') ||
          (response.failureSource === 'upstream_error' &&
            response.providerStatus === undefined &&
            response.errorCode === 'SERVICE_UNAVAILABLE')
        );
      };
      let outcome = await attempt();
      while (rateLimitRetries < delays.length) {
        if ('transportError' in outcome) {
          if (outcome.elapsedMs >= UPSTREAM_TIMEOUT_RETRY_CEILING_MS) break;
        } else {
          if (!retryableResponse(outcome.response)) break;
          // A 524 or another response that already consumed the usual ~100 s
          // upstream timeout is terminal. This also avoids retrying a very late
          // 429 rather than extending a completed provider wait.
          if (outcome.elapsedMs >= UPSTREAM_TIMEOUT_RETRY_CEILING_MS) break;
        }
        const wait = delays[rateLimitRetries]!;
        const remainingMs = input.timeoutMs - (Date.now() - started);
        if (
          !Number.isSafeInteger(wait) ||
          wait < 0 ||
          wait > 10000 ||
          remainingMs - wait < MIN_RETRY_REMAINING_MS
        )
          break;
        if (options.rateLimitRetry?.signal?.aborted)
          throw Object.assign(new Error('USER_CANCELLED'), {
            code: 'USER_CANCELLED',
          });
        rateLimitRetries++;
        try {
          await retryDelay(wait, undefined, {
            signal: options.rateLimitRetry?.signal,
          });
        } catch {
          if (options.rateLimitRetry?.signal?.aborted)
            throw Object.assign(new Error('USER_CANCELLED'), {
              code: 'USER_CANCELLED',
            });
          throw Object.assign(new Error('SERVICE_UNAVAILABLE'), {
            code: 'SERVICE_UNAVAILABLE',
          });
        }
        if (options.rateLimitRetry?.signal?.aborted)
          throw Object.assign(new Error('USER_CANCELLED'), {
            code: 'USER_CANCELLED',
          });
        if (input.timeoutMs - (Date.now() - started) <= 0)
          throw Object.assign(new Error('MODEL_TIMEOUT'), {
            code: 'MODEL_TIMEOUT',
          });
        outcome = await attempt();
      }
      if ('transportError' in outcome) throw outcome.transportError;
      return outcome.response;
    };

    try {
      let response: ProviderResponse;
      try {
        response = await sendWithUsage(messages);
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'VISUAL_IMAGE_ABSENT'
        ) {
          return preflight('capability_missing', 'MODEL_CAPABILITY_MISSING', {
            assessment: assessCriterionOutput({
              data: null,
              expectedCriterionId: input.criterion?.id ?? FIXTURE.criterionId,
              knownEvidenceIds: input.knownEvidenceIds ?? [],
              criterionKind: 'visual',
              imageInput: false,
            }),
          });
        }
        throw error;
      }
      const stopped = stopForProvider(response);
      if (stopped) return stopped;
      if (input.purpose === 'probe') {
        const parsed = parseJson(response.raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          return finish('malformed', 'VALIDATION_ERROR', null, null);
        return finish('ok', null, parsed, null);
      }
      if (response.outputMetadata?.finishReason === 'length') {
        outputShapeTrace.push(classifyOutputShape(response.raw));
        outputShapeDiagnostics.push(
          classifyOutputShapeDiagnostics(response.raw, response.outputMetadata),
        );
        return finish(
          'malformed',
          'MODEL_OUTPUT_TRUNCATED',
          null,
          null,
          'invalid_json',
        );
      }
      let parsed = parseWithSchema(response.raw, validator, input.outputSchema);
      if (parsed.ok && parsed.recoveredFromFence) {
        outputShapeTrace.push(classifyOutputShape(response.raw));
        outputShapeDiagnostics.push(
          classifyOutputShapeDiagnostics(response.raw, response.outputMetadata),
        );
      }
      if (!parsed.ok) {
        outputShapeTrace.push(classifyOutputShape(response.raw));
        outputShapeDiagnostics.push(
          classifyOutputShapeDiagnostics(response.raw, response.outputMetadata),
        );
        schemaErrorTrace.push(...parsed.errors);
      }
      // Every provider attempt has its own budget reservation; each also uses
      // the original call deadline in sendOnce(). A first reply that is not
      // JSON, or a structured decision that misses its schema, can receive a
      // second repair; every other schema mismatch keeps the single repair.
      const requiredOutputFields = Array.isArray(input.outputSchema['required'])
        ? (input.outputSchema['required'] as unknown[])
        : [];
      const isDecisionSchema =
        requiredOutputFields.includes('done') &&
        requiredOutputFields.includes('toolCalls');
      const initialFailureKind = parsed.ok ? null : parsed.kind;
      const allowSecondDecisionRepair =
        input.purpose === 'decide' &&
        isDecisionSchema &&
        initialFailureKind === 'schema_mismatch';
      const allowSecondInvalidJsonRepair =
        initialFailureKind === 'invalid_json';
      const maxRepairs =
        allowSecondDecisionRepair || allowSecondInvalidJsonRepair ? 2 : 1;
      let previousRepair: ModelMessage | null = null;
      while (
        !parsed.ok &&
        repairCount < maxRepairs &&
        (repairCount === 0 ||
          allowSecondDecisionRepair ||
          allowSecondInvalidJsonRepair)
      ) {
        const priorFailure = parsed;
        repairCount++;
        // Every repair keeps the request it belongs to: an action or a verdict
        // must never be decided from a clipped excerpt of the evidence. The
        // last attempt replaces the earlier instruction with a stricter one.
        const repair = messageFromText(
          'user',
          formatRepairInstruction(
            input,
            priorFailure.kind,
            priorFailure.errors,
            repairCount > 1,
          ),
        );
        if (previousRepair) {
          const stale = previousRepair;
          pinned.delete(stale);
          messages = messages.filter((message) => message !== stale);
        }
        previousRepair = repair;
        pinned.add(repair);
        messages = [...messages, repair];
        // A long case can sit right at its input limit. Make room the same way
        // the first request does before giving up.
        while (
          (estimateTokens(JSON.stringify(messages)) ?? 1) + imageTokenEstimate >
          maxInput
        ) {
          const next = dropHistory(messages);
          if (!next)
            throw Object.assign(new Error('MODEL_CONTEXT_EXCEEDED'), {
              code: 'BUDGET_EXCEEDED',
            });
          messages = next;
        }
        response = await sendWithUsage(messages);
        const repairedStop = stopForProvider(response);
        if (repairedStop) return repairedStop;
        if (response.outputMetadata?.finishReason === 'length') {
          outputShapeTrace.push(classifyOutputShape(response.raw));
          outputShapeDiagnostics.push(
            classifyOutputShapeDiagnostics(
              response.raw,
              response.outputMetadata,
            ),
          );
          return finish(
            'malformed',
            'MODEL_OUTPUT_TRUNCATED',
            null,
            null,
            'invalid_json',
          );
        }
        parsed = parseWithSchema(response.raw, validator, input.outputSchema);
        if (!parsed.ok) {
          outputShapeTrace.push(classifyOutputShape(response.raw));
          outputShapeDiagnostics.push(
            classifyOutputShapeDiagnostics(
              response.raw,
              response.outputMetadata,
            ),
          );
        }
      }
      if (!parsed.ok)
        return finish('malformed', 'VALIDATION_ERROR', null, null, parsed.kind);
      if (!toolCallsMatchContract(parsed.value))
        return finish(
          'malformed',
          'VALIDATION_ERROR',
          null,
          null,
          'tool_contract_mismatch',
        );
      if (input.purpose === 'assert') {
        const assessment = assessCriterionOutput({
          data: parsed.value,
          expectedCriterionId: input.criterion?.id ?? FIXTURE.criterionId,
          knownEvidenceIds: input.knownEvidenceIds ?? [],
          criterionKind: input.criterion?.kind ?? 'semantic',
          imageInput: profile.capabilities.imageInput,
          ...(visual ? { imageTransmitted: visualTransmitted } : {}),
        });
        const requestResult =
          assessment.reasonCode === 'FAKE_EVIDENCE'
            ? 'fake_evidence'
            : assessment.verdictStatus;
        const published = publishedCriterionResult(assessment);
        if (!published)
          return finish('malformed', 'VALIDATION_ERROR', null, assessment);
        return finish(
          requestResult,
          assessment.verdictStatus === 'blocked' ? assessment.reasonCode : null,
          published,
          assessment,
        );
      }
      return finish(
        repairCount > 0 || parsed.recoveredFromFence ? 'repaired' : 'ok',
        null,
        parsed.value,
        null,
      );
    } catch (error) {
      const code =
        typeof error === 'object' && error && 'code' in error
          ? String(error.code)
          : '';
      const outcome = mapProviderCode(code);
      if (providerCalls > attempts.length)
        attempts.push({
          source: 'estimated',
          inputTokens: attemptInputTokens,
          outputTokens: null,
        });
      const record = finish(
        outcome.requestResult,
        outcome.errorCode,
        null,
        null,
      );
      if (hasPartialProviderOutput(error)) record.receivedContent = true;
      return record;
    }
  }

  return {
    capabilityProbe(profileId, timeoutMs = 1000) {
      const probeStarted = Date.now();
      const profile = profiles.get(profileId);
      if (profile && profile.status === 'disabled') {
        const record = failure({
          method: 'capabilityProbe',
          profileId,
          profileVersion: profile.version,
          modelId: profile.configuredModelId,
          adapterVersion: options.adapter.version,
          promptVersion: 'probe.3',
          role: 'coordinator',
          purpose: 'probe',
          requestResult: 'capability_missing',
          errorCode: 'MODEL_CAPABILITY_MISSING',
          providerCalls: 0,
        });
        record.data = probeResult(
          profileId,
          {
            structuredOutput: profile.capabilities.structuredOutput,
            nativeTools: profile.capabilities.nativeTools,
            imageInput: profile.capabilities.imageInput,
          },
          'disabled',
          ['剖面已禁用'],
        );
        return Promise.resolve(record);
      }
      return run('capabilityProbe', {
        taskId: FIXTURE.taskId,
        profileId,
        contextVersion: 1,
        role: 'coordinator',
        promptVersion: 'probe.3',
        purpose: 'probe',
        messages: [
          {
            role: 'user',
            // A deterministic JSON round trip tests formatting without
            // asking a reasoning model to introspect unmeasured abilities.
            content: [
              {
                type: 'text',
                text: '能力探测：这是 JSON 格式连通性检查，请原样返回 {"structuredOutput":true,"nativeTools":false,"imageInput":false}。不要自评能力，不要解释。',
              },
            ],
          },
        ],
        approvedImageIds: [],
        toolSchemas: [],
        // Shaped like the real decision/plan schemas (optional fields,
        // length limits, string formats): a provider that refuses those must
        // fail this probe instead of passing it and rejecting real calls.
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['structuredOutput', 'nativeTools', 'imageInput'],
          properties: {
            structuredOutput: { type: 'boolean' },
            nativeTools: { type: 'boolean' },
            imageInput: { type: 'boolean' },
            note: { type: 'string', maxLength: 200 },
            source: {
              type: 'string',
              format: 'uri',
              maxLength: 2048,
              pattern: '^https?://',
            },
          },
        },
        timeoutMs,
        maxOutputTokens: capabilityProbeOutputTokenLimit(profile),
      }).then(async (record) => {
        if (
          record.requestResult !== 'ok' ||
          !record.data ||
          typeof record.data !== 'object'
        ) {
          if (record.errorCode === 'MODEL_CAPABILITY_MISSING') {
            record.data = probeResult(
              profileId,
              {
                structuredOutput: false,
                nativeTools: false,
                imageInput: false,
              },
              'degraded',
              [
                '图片不受支持。视觉验收不能改成文本验收。',
                '失败结果不把未实测能力写成可用。',
              ],
            );
          }
          return record;
        }
        try {
          parseContract('ModelCapabilities', record.data);
        } catch {
          record.requestResult = 'malformed';
          record.errorCode = 'VALIDATION_ERROR';
          record.data = null;
          return record;
        }
        if (profile?.kind === 'stub') {
          const data = record.data as Record<string, unknown>;
          const capabilities = {
            structuredOutput: data['structuredOutput'] === true,
            nativeTools: data['nativeTools'] === true,
            imageInput: data['imageInput'] === true,
          };
          const status =
            !capabilities.structuredOutput || !capabilities.nativeTools
              ? 'degraded'
              : capabilities.imageInput
                ? 'ready'
                : 'degraded';
          const notes = capabilities.imageInput
            ? ['stub 脚本结果，不是供应商实测。']
            : ['图片不受支持。视觉验收不能改成文本验收。'];
          record.data = probeResult(profileId, capabilities, status, notes);
          return record;
        }
        if (!profile || !options.adapter.probeCapability) {
          record.data = probeResult(
            profileId,
            { structuredOutput: true, nativeTools: false, imageInput: false },
            'degraded',
            [
              '结构化输出探测通过。',
              '适配器未提供工具与图片探测，不采用模型自报。',
            ],
          );
          return record;
        }
        const capabilities = {
          structuredOutput: true,
          nativeTools: false,
          imageInput: false,
        };
        const notes = ['结构化输出已由本次探测的合法 JSON 验证。'];
        let apiKey: string;
        try {
          apiKey = options.decryptKey(profile.id, profile.encryptedApiKey!);
        } catch {
          apiKey = '';
        }
        if (!apiKey) {
          record.requestResult = 'not_configured';
          record.errorCode = 'MODEL_NOT_CONFIGURED';
          record.data = null;
          return record;
        }
        for (const capability of ['nativeTools', 'imageInput'] as const) {
          const remaining = timeoutMs - (Date.now() - probeStarted);
          if (remaining <= 0) {
            record.requestResult = 'timeout';
            record.errorCode = 'MODEL_TIMEOUT';
            record.data = null;
            record.latencyMs = Date.now() - probeStarted;
            return record;
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), remaining);
          try {
            const tested = await options.adapter.probeCapability(
              {
                endpoint: profile.endpoint,
                dataBoundary: profile.dataBoundary,
                model: profile.configuredModelId,
                apiKey,
                capability,
                responseFormat: profile.responseFormat ?? 'json_schema',
                maxOutputTokens: capabilityProbeOutputTokenLimit(profile),
                ...(profile.reasoningEffort
                  ? { reasoningEffort: profile.reasoningEffort }
                  : {}),
                ...(profile.contextWindowTokens === undefined
                  ? {}
                  : {
                      maxInputTokens:
                        modelContextTokenLimit(profile) -
                        capabilityProbeOutputTokenLimit(profile),
                    }),
              },
              controller.signal,
            );
            record.providerCalls += tested.providerCalls;
            record.requests += tested.providerCalls;
            if (tested.providerCalls > 0) {
              record.inputTokens =
                record.inputTokens === null
                  ? null
                  : record.inputTokens +
                    (tested.usage?.inputTokens ?? tested.estimatedInputTokens);
              record.outputTokens =
                record.outputTokens === null || !tested.usage
                  ? null
                  : record.outputTokens + tested.usage.outputTokens;
              const source = tested.usage ? 'reported' : 'estimated';
              if (record.usageSource !== source) record.usageSource = 'mixed';
            }
            record.latencyMs = Date.now() - probeStarted;
            if (tested.errorCode) {
              const outcome = mapProviderCode(tested.errorCode);
              record.requestResult = outcome.requestResult;
              record.errorCode = outcome.errorCode;
              record.data = null;
              return record;
            }
            record.reportedModelId ??= tested.reportedModelId;
            const modelChanged =
              tested.reportedModelId !== null &&
              record.reportedModelId !== tested.reportedModelId;
            capabilities[capability] = tested.supported && !modelChanged;
            notes.push(
              modelChanged
                ? `${capability === 'nativeTools' ? '原生工具调用' : '图片输入'}探测返回的模型标识与 JSON 探测不一致，未采纳本项能力结果。`
                : tested.note,
            );
          } finally {
            clearTimeout(timer);
          }
        }
        record.data = probeResult(
          profileId,
          capabilities,
          capabilities.nativeTools && capabilities.imageInput
            ? 'ready'
            : 'degraded',
          notes,
        );
        return record;
      });
    },
    generateDecision(input) {
      return run('generateDecision', input);
    },
    evaluateCriterion(input) {
      return run('evaluateCriterion', { ...input, purpose: 'assert' });
    },
    async complete(body, extra) {
      let request: ModelRequest;
      try {
        request = parseContract('ModelRequest', body);
      } catch {
        return failure({
          method: 'complete',
          requestResult: 'malformed',
          errorCode: 'VALIDATION_ERROR',
          promptVersion: extra.promptVersion,
          role: extra.role,
        });
      }
      const input: CallInput = {
        taskId: request.taskId,
        profileId: request.profileId,
        contextVersion: request.contextVersion,
        purpose: request.purpose,
        messages: request.messages,
        sensitiveValues: [
          ...(request.sensitiveValues ?? []),
          ...(extra.sensitiveValues ?? []),
        ],
        outputSchema: request.outputSchema as Record<string, unknown>,
        ...(request.maxOutputTokens !== undefined
          ? { maxOutputTokens: request.maxOutputTokens }
          : {}),
        role: extra.role,
        promptVersion: extra.promptVersion,
        approvedImageIds: extra.approvedImageIds,
        toolSchemas: extra.toolSchemas,
        timeoutMs: extra.timeoutMs,
        ...(extra.maxInputTokens !== undefined
          ? { maxInputTokens: extra.maxInputTokens }
          : {}),
        ...(extra.fallbackProfileId !== undefined
          ? { fallbackProfileId: extra.fallbackProfileId }
          : {}),
        ...(extra.knownEvidenceIds !== undefined
          ? { knownEvidenceIds: extra.knownEvidenceIds }
          : {}),
        ...(extra.criterion !== undefined
          ? { criterion: extra.criterion }
          : {}),
      };
      const record = await run('complete', input);
      if (
        request.purpose === 'assert' &&
        record.data !== null &&
        !record.errorCode
      ) {
        const assessment = record.assessment;
        const candidate =
          assessment?.criterionId && assessment.criterionResult
            ? {
                criterionId: assessment.criterionId,
                result: assessment.criterionResult,
                reason: assessment.reasonCode.slice(0, 2000),
                evidenceRefs: assessment.acceptedEvidenceRefs,
              }
            : null;
        const checked = candidate
          ? validateContract('CriterionResult', candidate)
          : null;
        if (!checked?.success) {
          record.data = null;
          record.errorCode = 'VALIDATION_ERROR';
          record.requestResult = 'malformed';
          return record;
        }
        // Provider JSON stays in rawOutput. It does not become the judgment.
        record.data = checked.data;
      }
      if (record.data === null || record.errorCode) return record;
      const result: ModelResult = {
        data: record.data as ModelResult['data'],
        configuredModelId: record.modelId ?? '',
        reportedModelId: record.reportedModelId,
        usage: {
          profileId: record.profileId,
          configuredModelId: record.modelId ?? '',
          reportedModelId: record.reportedModelId,
          requests: record.requests,
          inputTokens: record.inputTokens,
          outputTokens: record.outputTokens,
          usageSource: record.usageSource,
        },
      };
      record.data = parseContract('ModelResult', result);
      return record;
    },
  };
}

function probeResult(
  profileId: string,
  capabilities: ModelProbeResult['capabilities'],
  status: ModelProbeResult['status'],
  notes: string[],
): ModelProbeResult {
  return parseContract('ModelProbeResult', {
    profileId,
    capabilities,
    status,
    notes,
  });
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function classifyOutputShapeDiagnostics(
  raw: string,
  metadata?: ProviderOutputMetadata,
): OutputShapeDiagnostic {
  const lengthBucket: OutputShapeDiagnostic['lengthBucket'] =
    raw.length === 0
      ? 'empty'
      : raw.length <= 64
        ? '1-64'
        : raw.length <= 256
          ? '65-256'
          : raw.length <= 1024
            ? '257-1024'
            : raw.length <= 4096
              ? '1025-4096'
              : '4097+';
  const parsed = parseJson(raw);
  const root =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const choices = root?.['choices'];
  const firstChoice =
    Array.isArray(choices) && choices[0] && typeof choices[0] === 'object'
      ? (choices[0] as Record<string, unknown>)
      : null;
  const message =
    firstChoice?.['message'] && typeof firstChoice['message'] === 'object'
      ? (firstChoice['message'] as Record<string, unknown>)
      : null;
  const finishReason = metadata?.finishReason ?? firstChoice?.['finish_reason'];
  const safeFinishReason: OutputShapeDiagnostic['finishReason'] =
    finishReason === 'stop' ||
    finishReason === 'length' ||
    finishReason === 'tool_calls' ||
    finishReason === 'function_call' ||
    finishReason === 'content_filter'
      ? finishReason
      : firstChoice && finishReason !== null && finishReason !== undefined
        ? 'other'
        : 'unknown';
  const calls = message?.['tool_calls'];
  const toolCallCount: OutputShapeDiagnostic['toolCallCount'] =
    metadata?.toolCallCount ??
    (Array.isArray(calls)
      ? calls.length === 0
        ? 'none'
        : calls.length === 1
          ? 'one'
          : 'multiple'
      : message
        ? 'none'
        : 'unknown');
  const content = message?.['content'];
  const contentChannel: OutputShapeDiagnostic['contentChannel'] =
    metadata?.contentChannel ??
    (typeof content === 'string'
      ? content.trim().length > 0
        ? 'nonempty'
        : 'empty'
      : message
        ? 'empty'
        : 'unknown');
  return {
    lengthBucket,
    containsCodeFence: raw.includes('```'),
    hasOpeningBrace: raw.includes('{'),
    hasClosingBrace: raw.includes('}'),
    finishReason: safeFinishReason,
    contentChannel,
    toolCallCount,
  };
}

function classifyOutputShape(
  raw: string,
): NonNullable<CallRecord['outputShapeTrace']>[number] {
  const text = raw.trimStart();
  if (!text) return 'empty';
  if (text.startsWith('{')) {
    // This scanner does not repair JSON. It emits one safe category only:
    // incomplete container/string vs syntactically broken but closed object.
    const stack: string[] = [];
    let quoted = false;
    let escaped = false;
    let mismatched = false;
    for (const char of text) {
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === '{' || char === '[') stack.push(char);
      else if (char === '}' || char === ']') {
        const opening = stack.pop();
        if (
          (char === '}' && opening !== '{') ||
          (char === ']' && opening !== '[')
        )
          mismatched = true;
      }
    }
    if (quoted || stack.length > 0) return 'json_object_unclosed';
    if (mismatched) return 'json_object_balanced_invalid';
    return 'json_object_balanced_invalid';
  }
  if (text.startsWith('[')) return 'json_array_start';
  if (text.startsWith('```')) return 'code_fence_start';
  if (text.startsWith('<')) return 'markup_start';
  return 'other_text';
}

function formatRepairInstruction(
  input: CallInput,
  kind: 'invalid_json' | 'schema_mismatch',
  errors: readonly string[] = [],
  final = false,
): string {
  const syntax =
    kind === 'invalid_json'
      ? '上一条不是合法的完整 JSON。重新生成，不要续写上一条不完整的字符串或括号；所有属性名及字符串值使用双引号，禁止尾逗号。'
      : '上一条虽然是 JSON，但不符合批准的 outputSchema。只按原冻结 Schema 重新生成，字段类型及必填字段不得更改。';
  const required = Array.isArray(input.outputSchema['required'])
    ? (input.outputSchema['required'] as unknown[])
    : [];
  const decision =
    input.purpose === 'decide' &&
    required.includes('toolCalls') &&
    required.includes('done');
  // The frozen schema may also require the `note` annotation; the rewrite has to
  // name it, or the model would drop it and fail the same schema again.
  const noteRequired = decision && required.includes('note');
  const safeErrors =
    kind === 'schema_mismatch'
      ? [
          ...new Set(
            errors.map((error) =>
              error.replace(
                /:additionalProperties:[A-Za-z_][A-Za-z0-9_]{0,63}$/,
                ':additionalProperties',
              ),
            ),
          ),
        ]
          .filter(
            (error) =>
              error.length <= 200 &&
              /^\/[A-Za-z0-9_./*-]{0,160}:[A-Za-z][A-Za-z0-9_-]{0,40}(?::[A-Za-z_][A-Za-z0-9_]{0,63})?$/.test(
                error,
              ),
          )
          .slice(0, 4)
      : [];
  const diagnostics = safeErrors.length
    ? [
        `本次校验错误（仅结构路径和规则，不含字段值或页面原文）：\n${safeErrors.map((error) => `- ${error}`).join('\n')}`,
      ]
    : [];
  return [
    REPAIR_MARK,
    ...(final
      ? [
          '这是最后一次格式修复。内容依据上文的任务和最近一次观察，格式只按本请求冻结的 outputSchema：输出一个完整 JSON 对象，只输出 JSON，不要代码块、解释、前后缀或推理文本。',
          ...(decision
            ? [
                `严格只用这些顶层字段：{"done":boolean,"toolCalls":[{"name":"工具名","args":{}}]${noteRequired ? ',"note":"一句话说明这一步做什么"' : ''}}。如无工具调用则 toolCalls=[]；工具名称和参数必须来自原请求批准的 tools，不能臆造目标、参数或权限。`,
                ...(noteRequired
                  ? [
                      'note 是必填字段，且必须与 done、toolCalls 一样放在顶层；toolCalls 必须是数组；每项只能包含 name 和 args。',
                    ]
                  : []),
              ]
            : []),
          ...diagnostics,
        ]
      : [
          syntax,
          '必须输出一个完整且可直接 JSON.parse 的 JSON 对象；不要 Markdown、代码块、解释、前后缀或推理文本。',
          ...diagnostics,
          decision
            ? [
                `严格只用这些顶层字段：{"done":boolean,"toolCalls":[{"name":"工具名","args":{}}]${noteRequired ? ',"note":"一句话说明这一步做什么"' : ''}}。如无工具调用则 toolCalls=[]；工具名称和参数必须来自原请求批准的 tools，不能臆造目标、参数或权限。`,
                ...(noteRequired
                  ? [
                      '常见错位：note 必须与 done、toolCalls 一样放在顶层；toolCalls 必须是数组；每项只能包含 name 和 args；args 只能包含该工具定义的参数（如 target、url 或 text），不能把 note、done 或 toolCalls 放进 args。',
                    ]
                  : []),
              ].join('\n')
            : '必须完全满足原请求已经批准的 outputSchema，不能改写测试期望。',
          '这是原授权请求内有界的结构化重写，不允许增加工具执行或自行修改断言。',
        ]),
  ].join('\n\n');
}

/**
 * A decision schema marks `note` required so the model is instructed to always
 * annotate its decisions, but the annotation is documentation: a model that
 * omits it must still execute. Fill `note: null` (the schema allows null) before
 * validating, so a missing note is neither a repair round nor a discarded action.
 */
function fillMissingRequiredAnnotation(
  value: unknown,
  schema: Record<string, unknown> | null | undefined,
): unknown {
  if (!schema || !value || typeof value !== 'object' || Array.isArray(value))
    return value;
  const required = Array.isArray(schema['required']) ? schema['required'] : [];
  if (!required.includes('note')) return value;
  const properties = schema['properties'];
  if (!properties || typeof properties !== 'object') return value;
  const note = (properties as Record<string, unknown>)['note'];
  if (!note || typeof note !== 'object') return value;
  const type = (note as Record<string, unknown>)['type'];
  const nullable = Array.isArray(type)
    ? type.includes('null')
    : type === 'null' || type === undefined;
  if (!nullable) return value;
  const record = value as Record<string, unknown>;
  // A present null already validates; only an absent key needs filling.
  if (Object.hasOwn(record, 'note')) return value;
  return { ...record, note: null };
}

type JsonSchema = Record<string, unknown>;

function resolveSchema(schema: unknown, root: JsonSchema): JsonSchema | null {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema))
    return null;
  const ref = (schema as JsonSchema)['$ref'];
  if (typeof ref !== 'string') return schema as JsonSchema;
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref);
  const defs = match ? root[match[1]!] : null;
  const target =
    defs && typeof defs === 'object'
      ? (defs as Record<string, unknown>)[match![2]!]
      : null;
  return target && typeof target === 'object' ? (target as JsonSchema) : null;
}

function allowsNull(schema: JsonSchema): boolean {
  const type = schema['type'];
  if (Array.isArray(type)) return type.includes('null');
  if (type !== undefined) return type === 'null';
  const branches = schema['anyOf'] ?? schema['oneOf'];
  return Array.isArray(branches)
    ? branches.some(
        (branch) =>
          branch &&
          typeof branch === 'object' &&
          allowsNull(branch as JsonSchema),
      )
    : true;
}

/**
 * Non-strict json_schema lets a model fill every property it was shown, so an
 * unused optional field arrives empty (`"question": ""` on a dispatch decision
 * from gpt-6.2-astra) and fails minLength, twice, losing the whole plan. An
 * optional property whose value is null where null is not allowed, or "" where
 * minLength >= 1, means "absent": drop it before validating. Required fields
 * are never touched, so an empty required value still fails.
 */
function dropEmptyOptionalFields(
  value: unknown,
  schema: unknown,
  root: JsonSchema,
  depth = 0,
): unknown {
  const resolved = resolveSchema(schema, root);
  if (!resolved || depth > 32) return value;
  if (Array.isArray(value)) {
    const items = resolved['items'];
    return items
      ? value.map((item) =>
          dropEmptyOptionalFields(item, items, root, depth + 1),
        )
      : value;
  }
  if (!value || typeof value !== 'object') return value;
  const properties = resolved['properties'];
  if (!properties || typeof properties !== 'object') return value;
  const required = new Set(
    Array.isArray(resolved['required']) ? resolved['required'] : [],
  );
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const childSchema = Object.hasOwn(properties, key)
      ? resolveSchema((properties as Record<string, unknown>)[key], root)
      : null;
    if (childSchema && !required.has(key)) {
      const minLength = childSchema['minLength'];
      // An empty string can never satisfy minLength >= 1 or a format such as
      // uuid; an absent optional field means the same thing to the reader.
      if (
        (child === null && !allowsNull(childSchema)) ||
        (child === '' &&
          ((typeof minLength === 'number' && minLength >= 1) ||
            typeof childSchema['format'] === 'string'))
      )
        continue;
    }
    result[key] = childSchema
      ? dropEmptyOptionalFields(child, childSchema, root, depth + 1)
      : child;
  }
  return result;
}

function parseWithSchema(
  raw: string,
  validator: ReturnType<typeof ajv.compile> | null,
  schema?: Record<string, unknown>,
):
  | { ok: true; value: unknown; recoveredFromFence?: boolean }
  | {
      ok: false;
      kind: 'invalid_json' | 'schema_mismatch';
      errors: string[];
    } {
  let value = parseJson(raw);
  if (value === null) {
    const fences = [
      ...raw.matchAll(/```([^\r\n]*)\r?\n([\s\S]*?)\r?\n[ \t]*```/gu),
    ];
    // Recover only one explicitly fenced JSON document. Surrounding prose is
    // ignored only when the fence is unique; never scan or stitch free text.
    if (fences.length === 1) {
      const fence = fences[0]!;
      const fenceIndex = fence.index ?? 0;
      const prefix = raw.slice(0, fenceIndex);
      const suffix = raw.slice(fenceIndex + fence[0].length);
      const uniqueFence = !prefix.includes('```') && !suffix.includes('```');
      const language = fence[1]!.trim().toLowerCase();
      const fencedValue =
        uniqueFence && (language === '' || language === 'json')
          ? parseJson(fence[2]!)
          : null;
      if (
        fencedValue &&
        typeof fencedValue === 'object' &&
        !Array.isArray(fencedValue)
      ) {
        const normalizedFencedValue = dropEmptyOptionalFields(
          fillMissingRequiredAnnotation(fencedValue, schema),
          schema,
          schema ?? {},
        );
        if (!validator || !validator(normalizedFencedValue))
          return {
            ok: false,
            kind: 'schema_mismatch',
            errors: schemaErrorPaths(validator?.errors ?? [], schema),
          };
        return {
          ok: true,
          value: normalizedFencedValue,
          recoveredFromFence: true,
        };
      }
    }
    if (value === null) return { ok: false, kind: 'invalid_json', errors: [] };
  }
  value = fillMissingRequiredAnnotation(value, schema);
  if (schema) value = dropEmptyOptionalFields(value, schema, schema);
  if (!validator || !validator(value))
    return {
      ok: false,
      kind: 'schema_mismatch',
      errors: schemaErrorPaths(validator?.errors ?? [], schema),
    };
  return { ok: true, value };
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const schemaVocabularies = new WeakMap<object, ReadonlySet<string>>();

/** Every property name the frozen schema declares, including under `$defs`. */
function declaredPropertyNames(
  schema: Record<string, unknown> | undefined,
): ReadonlySet<string> {
  if (!schema) return new Set();
  const cached = schemaVocabularies.get(schema);
  if (cached) return cached;
  const names = new Set<string>();
  const seen = new Set<unknown>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const properties = (node as Record<string, unknown>)['properties'];
    if (
      properties &&
      typeof properties === 'object' &&
      !Array.isArray(properties)
    )
      for (const name of Object.keys(properties)) names.add(name);
    for (const value of Object.values(node)) visit(value);
  };
  visit(schema);
  schemaVocabularies.set(schema, names);
  return names;
}

/** Where the frozen schema rejects an output, in schema vocabulary only.
 * The output location keeps array indexes as `*` and object keys only when
 * the frozen schema itself declares that property name; any other key is
 * model-chosen text and becomes `*`. `schemaPath` alone is not enough: it
 * restarts at a `$ref` target, so `/cases/*:required:id` would read as a
 * top-level `/:required:id` in the trace and in the repair instruction.
 * Extra-property names are never kept. */
function schemaErrorPaths(
  errors: readonly {
    instancePath: string;
    keyword: string;
    params: Record<string, unknown>;
  }[],
  schema?: Record<string, unknown>,
): string[] {
  const vocabulary = declaredPropertyNames(schema);
  const seen = new Set<string>();
  for (const error of errors) {
    const location = error.instancePath
      .split('/')
      .slice(1)
      .map((part) => {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
        return IDENTIFIER.test(key) && vocabulary.has(key) ? key : '*';
      });
    const path =
      location.length > 0 ? `/${location.join('/')}`.slice(0, 160) : '/';
    const name = error.params['missingProperty'];
    const property =
      typeof name === 'string' && IDENTIFIER.test(name) ? `:${name}` : '';
    seen.add(`${path}:${error.keyword}${property}`);
    if (seen.size >= 6) break;
  }
  return [...seen];
}

function jsonObjectConstraint(input: CallInput): string {
  const tools = input.toolSchemas.map((tool) => ({
    name: tool.name,
    parameters: tool.parameters,
  }));
  // The canonical decision schema contains the complete ToolCall $defs tree
  // (~21 KB), even for coordinator's two allowed tools. Repeating it in a
  // json_object prompt can exceed the 4k-token request limit *before* a
  // provider call. Keep the full schema in the local AJV validator and the
  // tool-contract/permission checks; only compact the prompt's description.
  const required = Array.isArray(input.outputSchema['required'])
    ? (input.outputSchema['required'] as unknown[])
    : [];
  const decisionShape =
    input.purpose !== 'assert' &&
    input.outputSchema['type'] === 'object' &&
    required.includes('toolCalls') &&
    required.includes('done');
  // The frozen decision schema requires the `note` annotation. The compact
  // description is the only place the model is told the output shape in
  // json_object mode, so it has to name it too — otherwise "no other fields"
  // tells the model the opposite of the role prompt and steps lose their
  // thoughts. `note` goes first so the reason is written before the actions.
  const noteRequired = decisionShape && required.includes('note');
  const compactSchema = decisionShape
    ? {
        type: 'object',
        required: noteRequired
          ? ['note', 'done', 'toolCalls']
          : ['done', 'toolCalls'],
        additionalProperties: false,
        properties: {
          ...(noteRequired
            ? {
                note: {
                  type: ['string', 'null'],
                  description: '一句话中文说明这一步做什么、依据哪个观察',
                },
              }
            : {}),
          done: { type: 'boolean' },
          toolCalls: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'args'],
              properties: {
                name: { type: 'string' },
                args: { type: 'object' },
              },
            },
          },
        },
      }
    : input.outputSchema;
  return [
    '输出一个 JSON 对象，不要 Markdown，不要解释。',
    decisionShape
      ? noteRequired
        ? '必须返回 {"note":"一句话说明这一步做什么","done":boolean,"toolCalls":[{"name":工具名,"args":参数对象}]}；note 是必填字段（可以写一句中文说明这一步的目的和依据），无工具调用时 toolCalls=[]。仅使用列出的工具名称及其参数，不要增加上面没有列出的字段。'
        : '必须返回 {"done":boolean,"toolCalls":[{"name":工具名,"args":参数对象}]}；无工具调用时 toolCalls=[]。仅使用列出的工具名称及其参数，禁止增加其他字段。'
      : '该对象必须满足 outputSchema。',
    '若调用工具，toolCalls 的参数必须满足同名 parameters。',
    `outputSchema=${JSON.stringify(compactSchema)}`,
    `tools=${JSON.stringify(tools)}`,
  ].join('\n');
}

export function messageFromText(
  role: ModelMessage['role'],
  text: string,
): ModelMessage {
  return { role, content: [{ type: 'text', text }] };
}

export { FIXTURE, messageText };
