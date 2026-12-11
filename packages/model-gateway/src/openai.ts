import {
  OPENAI_STREAM_ENV,
  readOpenAIStreamOrJsonResponse,
  resolveOpenAIStreamEnabled,
  type OpenAIAdapterOptions,
  type OpenAIResponseReadResult,
} from './openai-stream.js';
import type { ModelMessage, ModelReasoningEffort } from '@localqa/contracts';
import type {
  ProviderAdapter,
  ProviderOutputMetadata,
  ProviderResponse,
  StructuredOutputMode,
  WireSchemaDiagnostic,
} from './adapter.js';
import { redactText } from './redact.js';
import { providerTransportError } from './transport-error.js';
import { probeProviderCapability } from './capability-probe.js';
import {
  OPENAI_INLINE_SCHEMA_MAX_BYTES,
  prepareOpenAIWireSchema,
} from './openai-wire-schema.js';

export const OPENAI_ADAPTER_VERSION = 'openai-compatible.2';

/** Diagnostic logs keep this prefix. It is not a parse input. */
export const OPENAI_DIAGNOSTIC_SAMPLE_CHARS = 2_000;

/**
 * Largest provider body that can be parsed as a completion.
 * A longer body fails closed. It is not sliced and then treated as success.
 */
export const OPENAI_RESPONSE_CHAR_LIMIT = 65_536;

export interface OpenAIToolSchema {
  name: string;
  parameters: Record<string, unknown>;
}

export interface OpenAICallShape {
  model: string;
  messages: readonly ModelMessage[];
  maxOutputTokens: number;
  outputSchema: Record<string, unknown>;
  tools: readonly OpenAIToolSchema[];
  responseFormat?: StructuredOutputMode;
  reasoningEffort?: ModelReasoningEffort;
  imageUrls?: Readonly<Record<string, string>>;
}

const IMAGE_DATA =
  /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** https or an image data URL we produced from approved bytes. */
export function legalImageUrl(url: string): boolean {
  return url.startsWith('https://') || IMAGE_DATA.test(url);
}

export function imageDataUrl(
  mediaType: string,
  bytes: Uint8Array,
): string | null {
  if (
    mediaType !== 'image/png' &&
    mediaType !== 'image/jpeg' &&
    mediaType !== 'image/gif' &&
    mediaType !== 'image/webp'
  ) {
    return null;
  }
  if (bytes.byteLength === 0) return null;
  return `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`;
}

function partToOpenAI(
  part: ModelMessage['content'][number],
  imageUrls: Readonly<Record<string, string>>,
): Record<string, unknown> {
  if (part.type === 'text') return { type: 'text', text: part.text };
  const url = imageUrls[part.artifactId];
  if (!url || !legalImageUrl(url)) {
    throw Object.assign(new Error('MODEL_NOT_CONFIGURED'), {
      code: 'MODEL_NOT_CONFIGURED',
    });
  }
  return { type: 'image_url', image_url: { url } };
}

/**
 * OpenAI chat-completions field names stay in this adapter.
 * max_completion_tokens, response_format and function tools are not reused
 * as the gateway's internal request.
 */
export function toOpenAIChatRequest(
  input: OpenAICallShape,
): Record<string, unknown> {
  return buildOpenAIChatRequest(input).body;
}

function buildOpenAIChatRequest(input: OpenAICallShape) {
  const mode = input.responseFormat ?? 'json_schema';
  const imageUrls = input.imageUrls ?? {};
  const wireSchemaDiagnostics: WireSchemaDiagnostic[] = [];
  function toWireSchema(
    root: Record<string, unknown>,
    target: WireSchemaDiagnostic['target'],
    toolIndex?: number,
  ) {
    const { schema, inlineSizeLimited } = prepareOpenAIWireSchema(root);
    if (inlineSizeLimited)
      wireSchemaDiagnostics.push({
        code: 'SCHEMA_INLINE_SIZE_LIMIT',
        target,
        ...(toolIndex === undefined ? {} : { toolIndex }),
        limitBytes: OPENAI_INLINE_SCHEMA_MAX_BYTES,
      });
    return schema;
  }
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages.map((message) => ({
      role: message.role === 'tool' ? 'user' : message.role,
      content: message.content.map((part) => partToOpenAI(part, imageUrls)),
    })),
    max_completion_tokens: input.maxOutputTokens,
  };
  if (input.reasoningEffort) body['reasoning_effort'] = input.reasoningEffort;
  if (mode === 'json_schema') {
    body['response_format'] = {
      type: 'json_schema',
      json_schema: {
        name: 'localqa_output',
        // Not strict: OpenAI strict mode requires every property to be
        // required and rejects keywords such as format/maxLength, which our
        // contract schemas use (optional fields, uri/uuid formats). Strict
        // requests were refused outright (HTTP 400/502 via apikey.casa); the
        // gateway validates every response against the schema itself.
        strict: false,
        // Projection/inlining apply to the provider envelope only.
        schema: toWireSchema(input.outputSchema, 'response_format'),
      },
    };
  } else if (mode === 'json_object') {
    body['response_format'] = { type: 'json_object' };
  }
  if (mode !== 'json_object' && input.tools.length > 0) {
    body['tools'] = input.tools.map((tool, index) => ({
      type: 'function',
      function: {
        name: tool.name,
        parameters: toWireSchema(tool.parameters, 'tool_parameters', index),
      },
    }));
  }
  return {
    body,
    ...(wireSchemaDiagnostics.length ? { wireSchemaDiagnostics } : {}),
  };
}

/** HTTPS is mandatory for external providers. HTTP requires an explicitly
 * internal model profile; direct adapter callers default to external. */
export function assertHttpsEndpoint(
  endpoint: string,
  dataBoundary: 'internal' | 'external' = 'external',
): void {
  let allowed = false;
  try {
    const url = new URL(endpoint);
    allowed =
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && dataBoundary === 'internal')) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
  } catch {
    // Invalid provider URLs fail closed before any network request.
  }
  if (!allowed)
    throw Object.assign(new Error('MODEL_NOT_CONFIGURED'), {
      code: 'MODEL_NOT_CONFIGURED',
    });
}

export function diagnosticSample(text: string): string {
  return text.slice(0, OPENAI_DIAGNOSTIC_SAMPLE_CHARS);
}

/**
 * hideSecret only removes a complete secret. A body cut on the parse cap can
 * end with a prefix of that secret; drop the prefix before the log is sampled.
 */
export function stripTrailingSecretPrefix(
  text: string,
  secret: string,
): string {
  if (!secret || secret.length < 2 || !text) return text;
  const max = Math.min(secret.length - 1, text.length);
  for (let size = max; size > 0; size -= 1) {
    if (text.endsWith(secret.slice(0, size))) {
      return `${text.slice(0, text.length - size)}[redacted]`;
    }
  }
  return text;
}

/** Redact the retained body, then keep the diagnostic prefix. */
export function redactThenSample(
  text: string,
  apiKey: string,
  overLimit = false,
): string {
  const retained = overLimit ? stripTrailingSecretPrefix(text, apiKey) : text;
  return diagnosticSample(redactText(retained, [apiKey]));
}

function boundedText(text: string): { text: string; overLimit: boolean } {
  if (text.length > OPENAI_RESPONSE_CHAR_LIMIT) {
    return {
      text: text.slice(0, OPENAI_RESPONSE_CHAR_LIMIT),
      overLimit: true,
    };
  }
  return { text, overLimit: false };
}

/**
 * Read the provider body until the parse bound.
 * Over-limit text is the retained bound, not a log sample. Callers redact it
 * before sampling. The extra streamed chunk is not kept.
 */
export async function readBoundedBody(
  response: Response,
): Promise<{ text: string; overLimit: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return boundedText(await response.text());
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > OPENAI_RESPONSE_CHAR_LIMIT) {
        await reader.cancel().catch(() => undefined);
        return boundedText(text);
      }
    }
    text += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  return boundedText(text);
}

function completionOutputMetadata(
  raw: string,
): ProviderOutputMetadata | undefined {
  let root: unknown;
  try {
    root = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (!root || typeof root !== 'object' || Array.isArray(root))
    return undefined;
  const choices = (root as Record<string, unknown>)['choices'];
  const choice =
    Array.isArray(choices) && choices[0] && typeof choices[0] === 'object'
      ? (choices[0] as Record<string, unknown>)
      : null;
  if (!choice) return undefined;
  const message =
    choice['message'] && typeof choice['message'] === 'object'
      ? (choice['message'] as Record<string, unknown>)
      : null;
  const reason = choice['finish_reason'];
  const finishReason: ProviderOutputMetadata['finishReason'] =
    reason === 'stop' ||
    reason === 'length' ||
    reason === 'tool_calls' ||
    reason === 'function_call' ||
    reason === 'content_filter'
      ? reason
      : reason == null
        ? 'unknown'
        : 'other';
  const calls = message?.['tool_calls'];
  const toolCallCount: ProviderOutputMetadata['toolCallCount'] = Array.isArray(
    calls,
  )
    ? calls.length === 0
      ? 'none'
      : calls.length === 1
        ? 'one'
        : 'multiple'
    : !message || calls === null || calls === undefined
      ? message
        ? 'none'
        : 'unknown'
      : 'unknown';
  const content = message?.['content'];
  const contentChannel: ProviderOutputMetadata['contentChannel'] =
    typeof content === 'string'
      ? content.trim().length > 0
        ? 'nonempty'
        : 'empty'
      : !message || content === null || content === undefined
        ? message
          ? 'empty'
          : 'unknown'
        : 'unknown';
  return { finishReason, contentChannel, toolCallCount };
}

function outputMetadataField(raw: string): {
  outputMetadata?: ProviderOutputMetadata;
} {
  const outputMetadata = completionOutputMetadata(raw);
  return outputMetadata ? { outputMetadata } : {};
}

function completionFields(text: string): {
  reportedModelId: string | null;
  usage: ProviderResponse['usage'];
} {
  const parsed = JSON.parse(text) as {
    model?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const reportedModelId =
    typeof parsed.model === 'string' ? parsed.model : null;
  const usage =
    parsed.usage &&
    typeof parsed.usage.prompt_tokens === 'number' &&
    typeof parsed.usage.completion_tokens === 'number'
      ? {
          inputTokens: parsed.usage.prompt_tokens,
          outputTokens: parsed.usage.completion_tokens,
        }
      : null;
  return { reportedModelId, usage };
}

/** Map an HTTP status onto a §7 code. 2xx is a completion and returns null. */
export function httpStatusError(status: number): ProviderResponse['errorCode'] {
  if (status >= 200 && status < 300) return null;
  if (status === 429) return 'RATE_LIMITED';
  if (status === 402) return 'MODEL_BILLING_REQUIRED';
  if (status === 401 || status === 403) return 'MODEL_NOT_CONFIGURED';
  if (status >= 400 && status < 500) return 'VALIDATION_ERROR';
  return 'SERVICE_UNAVAILABLE';
}

type UpstreamErrorEnvelope = {
  errorCode: Exclude<ProviderResponse['errorCode'], null>;
  providerStatus?: number;
};
function upstreamErrorEnvelope(text: string): UpstreamErrorEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return null;
  const outer = parsed as Record<string, unknown>;
  const candidate = outer['error'];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
    return null;
  const error = candidate as Record<string, unknown>;
  const rawStatus = error['status'] ?? error['http_status'];
  const providerStatus =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 400 &&
    rawStatus < 600
      ? rawStatus
      : undefined;
  if (providerStatus !== undefined)
    return {
      errorCode: httpStatusError(providerStatus) ?? 'SERVICE_UNAVAILABLE',
      providerStatus,
    };
  const code =
    typeof error['code'] === 'string' ? error['code'].toLowerCase() : '';
  if (
    ['rate_limit_exceeded', 'rate_limited', 'too_many_requests'].includes(code)
  )
    return { errorCode: 'RATE_LIMITED' };
  if (['timeout', 'model_timeout', 'request_timeout'].includes(code))
    return { errorCode: 'MODEL_TIMEOUT' };
  return { errorCode: 'SERVICE_UNAVAILABLE' };
}

export {
  OPENAI_STREAM_ENV,
  resolveOpenAIStreamEnabled,
  type OpenAIAdapterOptions,
};

export function createOpenAIAdapter(
  fetchImpl: typeof fetch,
  options?: OpenAIAdapterOptions,
): ProviderAdapter {
  const requestModes = new WeakMap<
    object,
    { responseFormat: string | undefined; hasImages: boolean }
  >();
  return {
    kind: 'openai_compatible',
    version: OPENAI_ADAPTER_VERSION,
    probeCapability(input, signal) {
      return probeProviderCapability(
        fetchImpl,
        'openai_compatible',
        input,
        signal,
      );
    },
    build(input) {
      assertHttpsEndpoint(input.endpoint, input.dataBoundary);
      const base = input.endpoint.replace(/\/$/, '');
      const built = buildOpenAIChatRequest(input);
      if (built.body && typeof built.body === 'object')
        requestModes.set(built.body, {
          responseFormat: input.responseFormat,
          hasImages: Object.keys(input.imageUrls ?? {}).length > 0,
        });
      return {
        endpoint: base.endsWith('/chat/completions')
          ? base
          : `${base}/chat/completions`,
        ...built,
      };
    },
    async send(input, signal): Promise<ProviderResponse> {
      const mode =
        input.body && typeof input.body === 'object'
          ? requestModes.get(input.body as object)
          : undefined;
      const streamAllowedForCall =
        options?.stream === true ||
        (mode?.responseFormat !== 'native_tools' && !mode?.hasImages);
      const useStream =
        streamAllowedForCall && resolveOpenAIStreamEnabled(options);
      const requestBody =
        useStream &&
        input.body !== null &&
        typeof input.body === 'object' &&
        !Array.isArray(input.body)
          ? {
              ...(input.body as Record<string, unknown>),
              stream: true,
              stream_options: { include_usage: true },
            }
          : input.body;
      let response: Response;
      let bounded: { text: string; overLimit: boolean } | null = null;
      let streamRead: OpenAIResponseReadResult | null = null;
      try {
        response = await fetchImpl(input.endpoint, {
          method: 'POST',
          signal,
          headers: {
            authorization: `Bearer ${input.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        });
      } catch (error) {
        // A rejected fetch has not yielded any response bytes. Retry only
        // known connection/TLS interruptions; upstream timeouts are terminal.
        throw providerTransportError(error, signal, false);
      }
      const statusError = httpStatusError(response.status);
      try {
        if (!useStream || statusError !== null) {
          bounded = await readBoundedBody(response);
        } else {
          streamRead = await readOpenAIStreamOrJsonResponse({
            response,
            signal,
            charLimit: OPENAI_RESPONSE_CHAR_LIMIT,
            statusMapper: httpStatusError,
          });
        }
      } catch (error) {
        if (signal.aborted) throw providerTransportError(error, signal, true);
        if (statusError !== null) {
          // A known retryable HTTP status remains authoritative even if its
          // diagnostic body could not be read. Status allowlisting excludes 524.
          bounded = { text: '', overLimit: false };
        } else {
          // The response started; do not replay a potentially partial stream.
          throw providerTransportError(error, signal, true);
        }
      }
      if (streamRead) {
        if (streamRead.kind === 'sse_over_limit') {
          // Partial SSE/JSON can split a secret between frames, not just at
          // the sample boundary. Do not log partial completion text.
          return {
            raw: '',
            logSample: 'OpenAI SSE response exceeded the size limit',
            httpStatus: response.status,
            reportedModelId:
              streamRead.reportedModelId === null
                ? null
                : redactText(streamRead.reportedModelId, [input.apiKey]),
            usage: streamRead.usage,
            errorCode: 'MODEL_OUTPUT_TRUNCATED',
          };
        }
        if (streamRead.kind === 'sse_error') {
          return {
            raw: '',
            logSample: redactThenSample(
              streamRead.rawSample,
              input.apiKey,
              streamRead.rawSampleTruncated,
            ),
            httpStatus: response.status,
            ...(streamRead.providerStatus === undefined
              ? {}
              : { providerStatus: streamRead.providerStatus }),
            reportedModelId:
              streamRead.reportedModelId === null
                ? null
                : redactText(streamRead.reportedModelId, [input.apiKey]),
            usage: streamRead.usage,
            errorCode: streamRead.errorCode,
            receivedContent: streamRead.receivedContent,
            failureSource: streamRead.providerError
              ? 'upstream_error'
              : 'invalid_stream',
            ...outputMetadataField(streamRead.rawSample),
          };
        }
        bounded =
          streamRead.kind === 'sse_ok'
            ? { text: streamRead.text, overLimit: false }
            : { text: streamRead.text, overLimit: streamRead.overLimit };
      }
      const resolvedBounded = bounded!;
      const logSample = redactThenSample(
        resolvedBounded.text,
        input.apiKey,
        resolvedBounded.overLimit,
      );
      if (resolvedBounded.overLimit) {
        return {
          raw: '',
          logSample,
          httpStatus: response.status,
          reportedModelId: null,
          usage: null,
          errorCode: statusError ?? 'MODEL_OUTPUT_TRUNCATED',
          ...(statusError ? { failureSource: 'http' as const } : {}),
        };
      }
      if (statusError) {
        return {
          raw: resolvedBounded.text,
          logSample,
          httpStatus: response.status,
          reportedModelId: null,
          usage: null,
          errorCode: statusError,
          failureSource: 'http',
          ...outputMetadataField(resolvedBounded.text),
        };
      }
      const embedded = upstreamErrorEnvelope(resolvedBounded.text);
      if (embedded) {
        return {
          raw: '',
          logSample,
          httpStatus: response.status,
          ...(embedded.providerStatus === undefined
            ? {}
            : { providerStatus: embedded.providerStatus }),
          reportedModelId: null,
          usage: null,
          errorCode: embedded.errorCode,
          receivedContent: false,
          failureSource: 'upstream_error',
          ...outputMetadataField(resolvedBounded.text),
        };
      }
      let reportedModelId: string | null = null;
      let usage: ProviderResponse['usage'];
      try {
        const fields = completionFields(resolvedBounded.text);
        reportedModelId = fields.reportedModelId;
        // A counted reasoning delta is not reported token usage. Keep null
        // for non-reported calls until a separate estimator field is wired
        // through the unchanged Gateway/settlement contract.
        usage = fields.usage;
      } catch {
        usage = null;
      }
      return {
        raw: resolvedBounded.text,
        logSample,
        httpStatus: response.status,
        reportedModelId,
        usage,
        errorCode: null,
        ...outputMetadataField(resolvedBounded.text),
      };
    },
  };
}
