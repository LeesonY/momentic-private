import {
  embeddedStatus,
  hasChatToolCallPrefix,
  hasChatToolOutput,
  mapEmbeddedErrorCode,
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
import { estimateTokens } from './usage.js';
import { probeProviderCapability } from './capability-probe.js';
import {
  decodeResponsesOutput,
  isResponsesEndpoint,
} from './openai-responses.js';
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
  responses: boolean,
): Record<string, unknown> {
  if (part.type === 'text')
    return { type: responses ? 'input_text' : 'text', text: part.text };
  const url = imageUrls[part.artifactId];
  if (!url || !legalImageUrl(url)) {
    throw Object.assign(new Error('MODEL_NOT_CONFIGURED'), {
      code: 'MODEL_NOT_CONFIGURED',
    });
  }
  return responses
    ? { type: 'input_image', image_url: url, detail: 'auto' }
    : { type: 'image_url', image_url: { url } };
}

/**
 * OpenAI chat-completions field names stay in this adapter.
 * max_completion_tokens, response_format and function tools are not reused
 * as the gateway's internal request.
 */
export function toOpenAIChatRequest(
  input: OpenAICallShape,
): Record<string, unknown> {
  return buildOpenAIRequest(input, false).body;
}

function buildOpenAIRequest(input: OpenAICallShape, responses: boolean) {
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
  const messages = input.messages.map((message) => ({
    // A tool receipt is untrusted observation text, not a provider call ID.
    role: message.role === 'tool' ? 'user' : message.role,
    content: message.content.map((part) =>
      partToOpenAI(part, imageUrls, responses),
    ),
  }));
  const body: Record<string, unknown> = responses
    ? {
        model: input.model,
        input: messages,
        store: false,
        max_output_tokens: input.maxOutputTokens,
      }
    : {
        model: input.model,
        messages,
        max_completion_tokens: input.maxOutputTokens,
      };
  if (input.reasoningEffort) {
    if (responses) body['reasoning'] = { effort: input.reasoningEffort };
    else body['reasoning_effort'] = input.reasoningEffort;
  }
  if (mode !== 'native_tools') {
    // The local validator checks the original schema. Provider strict mode
    // rejects optional fields and formats used by our contracts.
    const schema =
      mode === 'json_schema'
        ? {
            name: 'localqa_output',
            strict: false,
            schema: toWireSchema(input.outputSchema, 'response_format'),
          }
        : undefined;
    if (responses) body['text'] = { format: { type: mode, ...schema } };
    else
      body['response_format'] = {
        type: mode,
        ...(schema ? { json_schema: schema } : {}),
      };
  }
  if (mode !== 'json_object' && input.tools.length > 0) {
    body['tools'] = input.tools.map((tool, index) => {
      const fn = {
        name: tool.name,
        parameters: toWireSchema(tool.parameters, 'tool_parameters', index),
      };
      return responses
        ? { type: 'function', ...fn, strict: false }
        : { type: 'function', function: fn };
    });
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

type ChatCompletion = {
  model?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  choices?: unknown;
  error?: unknown;
};

function parseChatCompletion(raw: string): ChatCompletion | null {
  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  return root as ChatCompletion;
}

function completionOutputMetadata(
  choices: unknown,
): ProviderOutputMetadata | undefined {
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

function outputMetadataField(completion: ChatCompletion | null): {
  outputMetadata?: ProviderOutputMetadata;
} {
  const outputMetadata = completionOutputMetadata(completion?.choices);
  return outputMetadata ? { outputMetadata } : {};
}

// Validate only after SSE deltas have been joined. A broken argument string
// would otherwise fall through to the gateway as a repairable envelope.
function chatToolError(
  completion: ChatCompletion | null,
  {
    text,
    overLimit,
    receivedContent,
  }: { text: string; overLimit: boolean; receivedContent?: boolean },
): ProviderResponse['errorCode'] {
  if (!completion) {
    if (!receivedContent && !hasChatToolCallPrefix(text)) return null;
    return overLimit ? 'MODEL_OUTPUT_TRUNCATED' : 'VALIDATION_ERROR';
  }
  const { choices } = completion;
  if (!Array.isArray(choices)) return null;
  for (const choice of choices) {
    const { message, delta, finish_reason } = choice ?? {};
    if (!hasChatToolOutput(message) && !hasChatToolOutput(delta)) continue;
    if (finish_reason === 'length') return 'MODEL_OUTPUT_TRUNCATED';
    // A lone chunk isn't a completion. Legacy function_call is not a
    // supported execution channel, and must not fall into schema repair.
    if (
      hasChatToolOutput(delta) ||
      message?.function_call != null ||
      completion.error != null
    )
      return 'VALIDATION_ERROR';
    for (const call of message.tool_calls) {
      const args = call?.function?.arguments;
      if (typeof args !== 'string') return 'VALIDATION_ERROR';
      try {
        const value: unknown = JSON.parse(args);
        if (!value || typeof value !== 'object' || Array.isArray(value))
          return 'VALIDATION_ERROR';
      } catch {
        return 'VALIDATION_ERROR';
      }
    }
  }
  return null;
}

function chatStreamEnabled(
  options: OpenAIAdapterOptions | undefined,
  mode: { responseFormat: string | undefined; hasImages: boolean },
): boolean {
  const allowed =
    options?.stream === true ||
    (mode.responseFormat !== 'native_tools' && !mode.hasImages);
  return allowed && resolveOpenAIStreamEnabled(options);
}

function completionFields(parsed: ChatCompletion | null): {
  reportedModelId: string | null;
  usage: ProviderResponse['usage'];
} {
  const reportedModelId =
    typeof parsed?.model === 'string' ? parsed.model : null;
  const usage =
    parsed?.usage &&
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
function upstreamErrorEnvelope(
  candidate: unknown,
): UpstreamErrorEnvelope | null {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
    return null;
  const providerStatus = embeddedStatus(candidate);
  return {
    errorCode: mapEmbeddedErrorCode(candidate, httpStatusError),
    ...(providerStatus === undefined ? {} : { providerStatus }),
  };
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
    {
      responseFormat: string | undefined;
      hasImages: boolean;
      useStream: boolean;
    }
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
        undefined,
        options,
      );
    },
    build(input) {
      assertHttpsEndpoint(input.endpoint, input.dataBoundary);
      const base = input.endpoint.replace(/\/+$/, '');
      const responses = isResponsesEndpoint(base);
      const built = buildOpenAIRequest(input, responses);
      const requestMode = {
        responseFormat: input.responseFormat,
        hasImages: Object.keys(input.imageUrls ?? {}).length > 0,
      };
      const useStream = !responses && chatStreamEnabled(options, requestMode);
      if (!responses)
        requestModes.set(built.body, { ...requestMode, useStream });
      // Count the exact wire payload at admission: Chat adds these streaming
      // fields in send(), so omitting them can exceed the declared context.
      if (responses && resolveOpenAIStreamEnabled(options))
        built.body['stream'] = true;
      const estimatedBody = useStream
        ? {
            ...built.body,
            stream: true,
            stream_options: { include_usage: true },
          }
        : built.body;
      const estimatedInputTokens =
        estimateTokens(JSON.stringify(estimatedBody)) ?? 1;
      return {
        endpoint:
          responses || base.endsWith('/chat/completions')
            ? base
            : `${base}/chat/completions`,
        ...built,
        estimatedInputTokens,
      };
    },
    async send(input, signal): Promise<ProviderResponse> {
      const mode =
        input.body && typeof input.body === 'object'
          ? requestModes.get(input.body as object)
          : undefined;
      const responses = isResponsesEndpoint(input.endpoint);
      const useStream =
        !responses &&
        (mode?.useStream ??
          chatStreamEnabled(options, {
            responseFormat: mode?.responseFormat,
            hasImages: mode?.hasImages ?? false,
          }));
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
      let bounded: {
        text: string;
        overLimit: boolean;
        receivedContent?: boolean;
      } | null = null;
      let streamRead: OpenAIResponseReadResult | null = null;
      try {
        response = await fetchImpl(input.endpoint, {
          method: 'POST',
          signal,
          ...(responses ? { redirect: 'error' as const } : {}),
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
      if (responses && statusError) {
        // The provider may echo requests and reasoning in an error body.
        // Only the status is needed and cleanup must not hold the deadline.
        void response.body?.cancel().catch(() => undefined);
        return {
          raw: '',
          logSample: `Responses HTTP ${response.status}`,
          httpStatus: response.status,
          reportedModelId: null,
          usage: null,
          errorCode: statusError,
          failureSource: 'http',
        };
      }
      try {
        if (statusError !== null) {
          bounded = await readBoundedBody(response);
        } else {
          streamRead = await readOpenAIStreamOrJsonResponse({
            response,
            responses,
            jsonOnly: !useStream && !responses,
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
        if (streamRead.kind === 'responses') {
          return decodeResponsesOutput(
            streamRead.response,
            input.apiKey,
            response.status,
            httpStatusError,
            streamRead.receivedContent,
            streamRead.overLimit,
          );
        }
        if (streamRead.kind === 'sse_over_limit') {
          // Partial SSE/JSON can split a secret between frames, not just at
          // the sample boundary. Do not log partial completion text.
          return {
            raw: '',
            logSample: 'OpenAI SSE response exceeded the size limit',
            ...(streamRead.receivedContent ? { receivedContent: true } : {}),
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
            ...outputMetadataField(parseChatCompletion(streamRead.rawSample)),
          };
        }
        bounded =
          streamRead.kind === 'sse_ok'
            ? { text: streamRead.text, overLimit: false }
            : streamRead;
      }
      const resolvedBounded = bounded!;
      if (responses && !statusError) {
        if (resolvedBounded.overLimit)
          return {
            raw: '',
            logSample: 'Responses output exceeded the size limit',
            receivedContent: true,
            httpStatus: response.status,
            reportedModelId: null,
            usage: null,
            errorCode: 'MODEL_OUTPUT_TRUNCATED',
          };
        return decodeResponsesOutput(
          resolvedBounded.text,
          input.apiKey,
          response.status,
          httpStatusError,
        );
      }
      const completion = resolvedBounded.overLimit
        ? null
        : parseChatCompletion(resolvedBounded.text);
      const toolError = statusError
        ? null
        : chatToolError(completion, resolvedBounded);
      const embedded = upstreamErrorEnvelope(completion?.error);
      if (toolError && !embedded)
        return {
          raw: '',
          logSample: 'Invalid Chat tool output',
          receivedContent: true,
          httpStatus: response.status,
          ...completionFields(completion),
          errorCode: toolError,
        };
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
          ...outputMetadataField(completion),
        };
      }
      if (embedded) {
        return {
          raw: '',
          logSample: toolError ? 'Invalid Chat tool output' : logSample,
          httpStatus: response.status,
          ...(embedded.providerStatus === undefined
            ? {}
            : { providerStatus: embedded.providerStatus }),
          reportedModelId: null,
          usage: null,
          errorCode: embedded.errorCode,
          receivedContent: !!toolError,
          failureSource: 'upstream_error',
          ...outputMetadataField(completion),
        };
      }
      return {
        raw: resolvedBounded.text,
        logSample,
        httpStatus: response.status,
        ...completionFields(completion),
        errorCode: null,
        ...outputMetadataField(completion),
      };
    },
  };
}
