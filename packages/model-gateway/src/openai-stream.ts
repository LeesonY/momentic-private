import type {
  ReadableStreamDefaultReader,
  ReadableStreamReadResult,
} from 'node:stream/web';
import { setImmediate as yieldToTimers } from 'node:timers/promises';
import type {
  ProviderErrorCode,
  ProviderOutputMetadata,
  ProviderUsage,
} from './adapter.js';

/**
 * Environment variable controlling whether `createOpenAIAdapter` uses SSE
 * streaming (`stream: true`) when `options.stream` is not explicitly supplied.
 * Disabled by default for backwards compatibility; enable it for verified
 * providers with `LOCALQA_OPENAI_STREAM=1` or `options.stream: true`.
 */
export const OPENAI_STREAM_ENV = 'LOCALQA_OPENAI_STREAM';

const OPENAI_STREAM_MAX_RAW_CHARS = 8 * 1024 * 1024;
const DECODE_CHUNK_BYTES = 64 * 1024;
const MAX_READS_WITHOUT_YIELD = 256;

export interface OpenAIAdapterOptions {
  /**
   * Request SSE streaming (`stream: true`, `stream_options: { include_usage: true }`)
   * on `send()`. When omitted, reads `process.env.LOCALQA_OPENAI_STREAM`
   * (defaults to `false`; set `1`, `true`, `on`, or `yes` to enable streaming).
   */
  readonly stream?: boolean | undefined;
}

export function resolveOpenAIStreamEnabled(
  options?: OpenAIAdapterOptions,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (options?.stream !== undefined) return options.stream;
  const raw = env[OPENAI_STREAM_ENV]?.trim().toLowerCase();
  if (!raw) return false;
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

type StreamMetadata = {
  readonly reportedModelId: string | null;
  readonly usage: ProviderUsage | null;
  readonly providerStatus?: number;
};

export type OpenAIResponseReadResult =
  | {
      readonly kind: 'json';
      readonly text: string;
      readonly overLimit: boolean;
      readonly receivedContent?: boolean;
    }
  | {
      readonly kind: 'responses';
      readonly response: Record<string, unknown>;
      readonly overLimit: boolean;
      readonly receivedContent: boolean;
    }
  | {
      readonly kind: 'sse_ok';
      readonly text: string;
      readonly outputMetadata: ProviderOutputMetadata;
    }
  | ({
      readonly kind: 'sse_over_limit';
      readonly receivedContent: boolean;
    } & StreamMetadata)
  | ({
      readonly kind: 'sse_error';
      readonly errorCode: Exclude<ProviderErrorCode, null>;
      readonly rawSample: string;
      readonly rawSampleTruncated: boolean;
      readonly providerError: boolean;
      readonly receivedContent: boolean;
    } & StreamMetadata);

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

interface ChoiceAccumulator {
  role: string;
  content: string | null;
  reasoning: string;
  refusal: string | null;
  toolCalls: Map<number, ToolCallAccumulator>;
  finishReason: string | null;
}

function createAbortError(): Error {
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError',
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractUsage(
  raw: Record<string, unknown> | null,
): ProviderUsage | null {
  if (!raw) return null;
  const promptTokens = raw['prompt_tokens'];
  const completionTokens = raw['completion_tokens'];
  if (
    typeof promptTokens === 'number' &&
    Number.isSafeInteger(promptTokens) &&
    promptTokens >= 0 &&
    typeof completionTokens === 'number' &&
    Number.isSafeInteger(completionTokens) &&
    completionTokens >= 0
  ) {
    return {
      inputTokens: promptTokens,
      outputTokens: completionTokens,
    };
  }
  return null;
}

export function embeddedStatus(errorValue: unknown): number | undefined {
  if (!isPlainObject(errorValue)) return undefined;
  const status = errorValue['status'] ?? errorValue['http_status'];
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 600
    ? status
    : undefined;
}

export function mapEmbeddedErrorCode(
  errorValue: unknown,
  statusMapper: (status: number) => ProviderErrorCode,
  responses = false,
): Exclude<ProviderErrorCode, null> {
  const status = embeddedStatus(errorValue);
  if (status !== undefined) {
    const mapped = statusMapper(status);
    if (mapped) return mapped;
  }
  if (isPlainObject(errorValue)) {
    const code =
      typeof errorValue['code'] === 'string'
        ? errorValue['code'].toLowerCase()
        : '';
    if (
      ['rate_limit_exceeded', 'rate_limited', 'too_many_requests'].includes(
        code,
      )
    )
      return 'RATE_LIMITED';
    if (['timeout', 'model_timeout', 'request_timeout'].includes(code))
      return 'MODEL_TIMEOUT';
    // Chat Completions historically maps all other status-less errors to
    // SERVICE_UNAVAILABLE. Only the explicit Responses route opts in here.
    if (!responses) return 'SERVICE_UNAVAILABLE';
    const type =
      typeof errorValue['type'] === 'string'
        ? errorValue['type'].toLowerCase()
        : '';
    if (
      [
        'invalid_api_key',
        'client_not_allowed',
        'model_not_found',
        'permission_denied',
      ].includes(code) ||
      ['authentication_error', 'permission_error', 'model_not_found'].includes(
        type,
      )
    )
      return 'MODEL_NOT_CONFIGURED';
    if (['insufficient_quota', 'billing_hard_limit_reached'].includes(code))
      return 'MODEL_BILLING_REQUIRED';
    if (
      type === 'invalid_request_error' ||
      code.startsWith('invalid_image') ||
      [
        'invalid_request_error',
        'invalid_prompt',
        'invalid_base64_image',
        'image_too_large',
        'image_too_small',
        'image_parse_error',
        'image_content_policy_violation',
        'image_file_too_large',
        'image_file_not_found',
        'unsupported_image_media_type',
        'empty_image_file',
        'failed_to_download_image',
        'content_filter',
        'invalid_json_schema',
        'context_length_exceeded',
        'unsupported_parameter',
        'chat_completions_disabled',
      ].includes(code)
    )
      return 'VALIDATION_ERROR';
  }
  return 'SERVICE_UNAVAILABLE';
}

function looksLikeSsePrefix(text: string): boolean {
  const stripped = text.replace(/^\uFEFF?(?:[ \t]*\r?\n)*/, '');
  return /^(?:data:|event:|id:|retry:|:)/.test(stripped);
}

type ByteReader = ReadableStreamDefaultReader<Uint8Array>;
type ByteReadResult = ReadableStreamReadResult<Uint8Array>;
type Utf8Decoder = InstanceType<typeof TextDecoder>;

function createSignalReader(reader: ByteReader, signal?: AbortSignal) {
  let cancelled = false;
  let reads = 0;
  let rejectRead: ((error: Error) => void) | undefined;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    // Cancellation is best effort; an upstream cleanup promise must not
    // delay a terminal frame, size refusal or deadline.
    void reader.cancel().catch(() => undefined);
  };
  const onAbort = () => {
    rejectRead?.(createAbortError());
    cancel();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    read: async (): Promise<ByteReadResult> => {
      // Immediately fulfilled reads can monopolize the microtask queue.
      // Give the existing total-deadline timer an opportunity to fire.
      if (++reads % MAX_READS_WITHOUT_YIELD === 0) await yieldToTimers();
      if (signal?.aborted) {
        cancel();
        return Promise.reject(createAbortError());
      }
      if (!signal) return reader.read();
      // There is at most one outstanding read. Racing every chunk against
      // one pending abort promise retains a reaction for every chunk.
      return new Promise((resolve, reject) => {
        rejectRead = reject;
        void reader.read().then(
          (result) => {
            rejectRead = undefined;
            resolve(result);
          },
          (error: unknown) => {
            rejectRead = undefined;
            reject(error);
          },
        );
      });
    },
    cancel,
    dispose: () => {
      signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    },
  };
}

export function hasChatToolOutput(part: unknown): boolean {
  if (!isPlainObject(part)) return false;
  const calls = part['tool_calls'];
  return (
    (Array.isArray(calls) && calls.length > 0) || part['function_call'] != null
  );
}

/** A broken envelope may end inside the first call. Ignore empty tool arrays
 * and escaped examples in assistant text so text-only repairs still work. */
export function hasChatToolCallPrefix(text: string): boolean {
  const keys =
    /"((?:[a-z_]|\\u[\da-fA-F]{4}){10,13})"\s*:\s*(\[(?!\s*\])|\{)/gu;
  for (const [, encoded, opener] of text.matchAll(keys)) {
    const key: unknown = JSON.parse(`"${encoded}"`);
    if (key === (opener === '[' ? 'tool_calls' : 'function_call')) return true;
  }
  return false;
}

function boundedJson(
  text: string,
  charLimit: number,
  responses: boolean,
): Extract<OpenAIResponseReadResult, { kind: 'json' }> {
  if (text.length <= charLimit) return { kind: 'json', text, overLimit: false };
  // Inspect the already decoded chunk before discarding its overflow. Never
  // read another chunk merely to decide whether a retry is safe.
  const receivedContent = responses || hasChatToolCallPrefix(text);
  return {
    kind: 'json',
    text: text.slice(0, charLimit),
    overLimit: true,
    receivedContent,
  };
}

function interruptedOutput(cause: unknown): Error {
  return Object.assign(new Error('Interrupted provider stream', { cause }), {
    receivedContent: true,
  });
}

async function readRemainingBoundedText(
  initialText: string,
  responses: boolean,
  streamDone: boolean,
  cancel: () => void,
  readChunk: () => Promise<ByteReadResult>,
  decoder: Utf8Decoder,
  charLimit: number,
  initialBytes?: Uint8Array,
): Promise<Extract<OpenAIResponseReadResult, { kind: 'json' }>> {
  let text = initialText;
  const append = (value: Uint8Array): boolean => {
    for (let start = 0; start < value.length; start += DECODE_CHUNK_BYTES) {
      text += decoder.decode(
        value.subarray(start, start + DECODE_CHUNK_BYTES),
        { stream: true },
      );
      if (text.length > charLimit) return false;
    }
    return true;
  };
  const limit = () => {
    if (!streamDone) cancel();
    return boundedJson(text, charLimit, responses);
  };
  if (text.length > charLimit || (initialBytes && !append(initialBytes)))
    return limit();
  if (!streamDone) {
    try {
      for (;;) {
        const { done, value } = await readChunk();
        if (done) break;
        if (!append(value)) return limit();
      }
    } catch (cause) {
      if (responses ? text.trim() : hasChatToolCallPrefix(text))
        throw interruptedOutput(cause);
      throw cause;
    }
    text += decoder.decode();
  }
  return boundedJson(text, charLimit, responses);
}

function serializeCompletion(input: {
  id: string | null;
  created: number | null;
  model: string | null;
  systemFingerprint: string | null;
  choices: Map<number, ChoiceAccumulator>;
  usage: Record<string, unknown> | null;
}): string {
  const orderedChoices = [...input.choices.entries()]
    .sort(([a], [b]) => a - b)
    .map(([choiceIndex, choice]) => {
      const orderedToolCalls = [...choice.toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, tc]) => ({
          id: tc.id,
          type: 'function' as const,
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        }));
      const message: Record<string, unknown> = {
        role: choice.role,
        content: choice.content,
        ...(choice.refusal !== null ? { refusal: choice.refusal } : {}),
        ...(choice.reasoning ? { reasoning_content: choice.reasoning } : {}),
        ...(orderedToolCalls.length > 0
          ? { tool_calls: orderedToolCalls }
          : {}),
      };
      return {
        index: choiceIndex,
        message,
        finish_reason: choice.finishReason,
      };
    });

  const envelope: Record<string, unknown> = {
    ...(input.id !== null ? { id: input.id } : {}),
    object: 'chat.completion',
    ...(input.created !== null ? { created: input.created } : {}),
    ...(input.model !== null ? { model: input.model } : {}),
    ...(input.systemFingerprint !== null
      ? { system_fingerprint: input.systemFingerprint }
      : {}),
    choices: orderedChoices,
    ...(input.usage !== null ? { usage: input.usage } : {}),
  };
  return JSON.stringify(envelope);
}

async function consumeSseStream(params: {
  initialText: string;
  initialDone: boolean;
  initialBytes?: Uint8Array;
  cancel: (() => void) | null;
  readChunk: (() => Promise<ByteReadResult>) | null;
  decoder: Utf8Decoder | null;
  signal: AbortSignal | undefined;
  charLimit: number;
  statusMapper: (status: number) => ProviderErrorCode;
  responses: boolean;
}): Promise<OpenAIResponseReadResult> {
  const { charLimit, statusMapper } = params;
  let terminalResponse: Record<string, unknown> | undefined;
  let responseId: string | undefined;
  const maxLineChars = charLimit * 2;

  let rawSample = '';
  let rawSampleTruncated = false;
  let totalRawChars = 0;
  let metadataChars = 0;
  // A cheap lower bound on serialized output, independent of input chunking.
  let completionChars = '{"object":"chat.completion","choices":[]}'.length;
  let lineBuffer = '';
  let skipLf = false;
  let currentEvent = '';
  let pendingData: string[] = [];
  let pendingDataChars = 0;
  let terminalRaw = '';
  let doneSeen = false;
  let stopped = false;
  let overLimit = false;
  let failure: Exclude<ProviderErrorCode, null> | null = null;
  let failureProviderStatus: number | undefined;
  let providerErrorFrame = false;
  let receivedContent = false;
  let receivedToolCall = false;

  let id: string | null = null;
  let created: number | null = null;
  let model: string | null = null;
  let systemFingerprint: string | null = null;
  let usage: Record<string, unknown> | null = null;
  const choices = new Map<number, ChoiceAccumulator>();

  const appendSample = (chunkText: string): void => {
    if (!chunkText) return;
    totalRawChars += chunkText.length;
    if (!rawSampleTruncated) {
      const remaining = charLimit - rawSample.length;
      if (chunkText.length <= remaining) {
        rawSample += chunkText;
      } else {
        rawSample += chunkText.slice(0, remaining);
        rawSampleTruncated = true;
      }
    }
    if (totalRawChars > OPENAI_STREAM_MAX_RAW_CHARS) {
      // The line that crossed the cap hasn't reached handleLine yet.
      if (!params.responses && hasChatToolCallPrefix(lineBuffer + chunkText))
        receivedToolCall = true;
      overLimit = true;
      stopped = true;
    }
  };

  const addOutput = (chars: number): boolean => {
    completionChars += chars;
    if (completionChars <= charLimit) return true;
    overLimit = true;
    stopped = true;
    return false;
  };
  // Count escaped controls and quotes, using one per surrogate half as a
  // lower bound: halves in different deltas can pair after concatenation.
  const escapedLength = (text: string): number => {
    let length = text.length;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (
        c === 34 ||
        c === 92 ||
        c === 8 ||
        c === 9 ||
        c === 10 ||
        c === 12 ||
        c === 13
      )
        length++;
      else if (c < 32) length += 5;
    }
    return length;
  };

  const getChoice = (index: number): ChoiceAccumulator | undefined => {
    let existing = choices.get(index);
    if (!existing) {
      if (
        !addOutput(
          '{"index":0,"message":{"role":"","content":""},"finish_reason":""}'
            .length,
        )
      )
        return undefined;
      existing = {
        role: 'assistant',
        content: null,
        refusal: null,
        reasoning: '',
        toolCalls: new Map<number, ToolCallAccumulator>(),
        finishReason: null,
      };
      choices.set(index, existing);
    }
    return existing;
  };

  const consumeChunk = (parsed: unknown): void => {
    if (!isPlainObject(parsed)) {
      failure = 'VALIDATION_ERROR';
      stopped = true;
      return;
    }
    // Mark every tool-bearing choice before validating or counting output.
    // An earlier oversized text field can stop the loop within the same frame.
    const rawChoices = parsed['choices'];
    if (
      Array.isArray(rawChoices) &&
      rawChoices.some(
        (choice: unknown) =>
          isPlainObject(choice) &&
          (hasChatToolOutput(choice['delta']) ||
            hasChatToolOutput(choice['message'])),
      )
    ) {
      receivedToolCall = true;
      receivedContent = true;
    }
    if (parsed['error'] !== undefined && parsed['error'] !== null) {
      providerErrorFrame = true;
      failureProviderStatus = embeddedStatus(parsed['error']);
      failure = mapEmbeddedErrorCode(
        parsed['error'],
        statusMapper,
        params.responses,
      );
      stopped = true;
      return;
    }
    const rawUsage = parsed['usage'];
    if (
      rawChoices !== undefined &&
      rawChoices !== null &&
      !Array.isArray(rawChoices)
    ) {
      failure = 'VALIDATION_ERROR';
      stopped = true;
      return;
    }
    if (
      rawUsage !== undefined &&
      rawUsage !== null &&
      !isPlainObject(rawUsage)
    ) {
      failure = 'VALIDATION_ERROR';
      stopped = true;
      return;
    }
    if (!Array.isArray(rawChoices) && !isPlainObject(rawUsage)) {
      failure = 'VALIDATION_ERROR';
      stopped = true;
      return;
    }

    if (typeof parsed['id'] === 'string' && parsed['id'].length > 0) {
      id = parsed['id'];
    }
    if (
      typeof parsed['created'] === 'number' &&
      Number.isFinite(parsed['created'])
    ) {
      created = parsed['created'];
    }
    if (typeof parsed['model'] === 'string' && parsed['model'].length > 0) {
      model = parsed['model'];
    }
    if (
      typeof parsed['system_fingerprint'] === 'string' &&
      parsed['system_fingerprint'].length > 0
    ) {
      systemFingerprint = parsed['system_fingerprint'];
    }
    if (isPlainObject(rawUsage) && extractUsage(rawUsage)) {
      usage = rawUsage;
    }

    if (Array.isArray(rawChoices)) {
      for (const [arrIndex, rawChoice] of rawChoices.entries()) {
        if (!isPlainObject(rawChoice)) {
          failure = 'VALIDATION_ERROR';
          stopped = true;
          return;
        }
        const rawIndex = rawChoice['index'];
        let choiceIndex: number;
        if (rawIndex === undefined) {
          choiceIndex = arrIndex;
        } else if (
          typeof rawIndex === 'number' &&
          Number.isSafeInteger(rawIndex) &&
          rawIndex >= 0
        ) {
          choiceIndex = rawIndex;
        } else {
          failure = 'VALIDATION_ERROR';
          stopped = true;
          return;
        }

        const choiceAcc = getChoice(choiceIndex);
        if (!choiceAcc) return;
        const finishReason = rawChoice['finish_reason'];
        if (typeof finishReason === 'string' && finishReason.length > 0) {
          choiceAcc.finishReason = finishReason;
        } else if (finishReason !== undefined && finishReason !== null) {
          failure = 'VALIDATION_ERROR';
          stopped = true;
          return;
        }

        const delta = rawChoice['delta'];
        // The SSE accumulator can only join delta.tool_calls. Never drop
        // unsupported call data and then publish a text-only completion.
        if (
          hasChatToolOutput(rawChoice['message']) ||
          (isPlainObject(delta) && delta['function_call'] != null)
        ) {
          failure =
            finishReason === 'length'
              ? 'MODEL_OUTPUT_TRUNCATED'
              : 'VALIDATION_ERROR';
          stopped = true;
          return;
        }
        if (delta !== undefined && delta !== null) {
          if (!isPlainObject(delta)) {
            failure = 'VALIDATION_ERROR';
            stopped = true;
            return;
          }
          if (typeof delta['role'] === 'string' && delta['role'].length > 0) {
            choiceAcc.role = delta['role'];
          } else if (delta['role'] !== undefined && delta['role'] !== null) {
            failure = 'VALIDATION_ERROR';
            stopped = true;
            return;
          }

          const content = delta['content'];
          if (typeof content === 'string') {
            if (content.length) receivedContent = true;
            if (!addOutput(escapedLength(content))) return;
            choiceAcc.content = (choiceAcc.content ?? '') + content;
          } else if (content !== undefined && content !== null) {
            failure = 'VALIDATION_ERROR';
            stopped = true;
            return;
          }

          const refusal = delta['refusal'];
          if (typeof refusal === 'string') {
            if (refusal.length) receivedContent = true;
            if (!addOutput(escapedLength(refusal))) return;
            choiceAcc.refusal = (choiceAcc.refusal ?? '') + refusal;
          } else if (refusal !== undefined && refusal !== null) {
            failure = 'VALIDATION_ERROR';
            stopped = true;
            return;
          }

          const reasoning = delta['reasoning_content'];
          if (typeof reasoning === 'string') {
            if (reasoning.length) receivedContent = true;
            if (!addOutput(escapedLength(reasoning))) return;
            choiceAcc.reasoning += reasoning;
          } else if (reasoning !== undefined && reasoning !== null) {
            failure = 'VALIDATION_ERROR';
            stopped = true;
            return;
          }

          const rawToolCalls = delta['tool_calls'];
          if (rawToolCalls !== undefined && rawToolCalls !== null) {
            if (!Array.isArray(rawToolCalls)) {
              failure = 'VALIDATION_ERROR';
              stopped = true;
              return;
            }
            for (const rawTc of rawToolCalls) {
              if (!isPlainObject(rawTc)) {
                failure = 'VALIDATION_ERROR';
                stopped = true;
                return;
              }
              const rawTcIndex = rawTc['index'];
              let tcIndex: number;
              if (rawTcIndex === undefined && rawToolCalls.length === 1) {
                tcIndex = 0;
              } else if (
                typeof rawTcIndex === 'number' &&
                Number.isSafeInteger(rawTcIndex) &&
                rawTcIndex >= 0
              ) {
                tcIndex = rawTcIndex;
              } else {
                failure = 'VALIDATION_ERROR';
                stopped = true;
                return;
              }

              if (
                rawTc['type'] !== undefined &&
                rawTc['type'] !== null &&
                rawTc['type'] !== 'function'
              ) {
                failure = 'VALIDATION_ERROR';
                stopped = true;
                return;
              }

              let tcAcc = choiceAcc.toolCalls.get(tcIndex);
              if (!tcAcc) {
                if (
                  !addOutput(
                    '{"id":"","type":"function","function":{"name":"","arguments":""}}'
                      .length,
                  )
                )
                  return;
                tcAcc = { id: '', name: '', arguments: '' };
                choiceAcc.toolCalls.set(tcIndex, tcAcc);
              }

              const tcId = rawTc['id'];
              if (typeof tcId === 'string' && tcId.length > 0) {
                if (tcAcc.id !== tcId) {
                  if (!addOutput(escapedLength(tcId))) return;
                  tcAcc.id += tcId;
                }
              } else if (tcId !== undefined && tcId !== null && tcId !== '') {
                failure = 'VALIDATION_ERROR';
                stopped = true;
                return;
              }

              const fn = rawTc['function'];
              if (fn !== undefined && fn !== null) {
                if (!isPlainObject(fn)) {
                  failure = 'VALIDATION_ERROR';
                  stopped = true;
                  return;
                }
                const fnName = fn['name'];
                if (typeof fnName === 'string' && fnName.length > 0) {
                  if (!addOutput(escapedLength(fnName))) return;
                  tcAcc.name += fnName;
                } else if (
                  fnName !== undefined &&
                  fnName !== null &&
                  fnName !== ''
                ) {
                  failure = 'VALIDATION_ERROR';
                  stopped = true;
                  return;
                }

                const fnArgs = fn['arguments'];
                if (typeof fnArgs === 'string') {
                  if (!addOutput(escapedLength(fnArgs))) return;
                  tcAcc.arguments += fnArgs;
                } else if (fnArgs !== undefined && fnArgs !== null) {
                  failure = 'VALIDATION_ERROR';
                  stopped = true;
                  return;
                }
              }
            }
          }
        }
      }
    }
  };

  const isOutputEvent = (type: unknown): boolean =>
    typeof type === 'string' &&
    (type.endsWith('.delta') ||
      type.endsWith('.done') ||
      type === 'response.output_item.added' ||
      type === 'response.content_part.added');

  const flushPendingData = (): void => {
    if (!pendingData.length) return;
    const joined = pendingData.join('\n');
    terminalRaw = joined;
    pendingData = [];
    pendingDataChars = 0;
    if (params.responses && isOutputEvent(currentEvent)) receivedContent = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(joined);
    } catch {
      // A broken frame may contain a partial tool call, including when two
      // data lines were joined because the event delimiter was missing.
      if (params.responses && joined.trim()) receivedContent = true;
      if (currentEvent !== 'error') {
        failure = 'VALIDATION_ERROR';
        stopped = true;
        return;
      }
    }
    if (params.responses && !isPlainObject(parsed) && joined.trim()) {
      receivedContent = true;
      failure = 'VALIDATION_ERROR';
      stopped = true;
      return;
    }
    if (params.responses && isPlainObject(parsed)) {
      // Record output before checking the event name, identity or errors.
      const snapshot = parsed['response'];
      if (
        isOutputEvent(parsed['type']) ||
        (isPlainObject(snapshot) &&
          Array.isArray(snapshot['output']) &&
          snapshot['output'].length > 0)
      )
        receivedContent = true;
    }
    // Event fields apply to the whole frame regardless of line order.
    if (
      currentEvent === 'error' ||
      (params.responses && isPlainObject(parsed) && parsed['type'] === 'error')
    ) {
      providerErrorFrame = true;
      const inner = isPlainObject(parsed)
        ? (parsed['error'] ?? parsed)
        : parsed;
      failureProviderStatus = embeddedStatus(inner);
      failure = mapEmbeddedErrorCode(inner, statusMapper, params.responses);
      stopped = true;
      return;
    }
    if (params.responses && isPlainObject(parsed)) {
      // Responses repeats the complete output in its terminal event. Never
      // execute a delta, a partial tool argument or an item from a failed turn.
      const type = parsed['type'] ?? currentEvent;
      if (parsed['error'] != null) {
        consumeChunk(parsed);
        return;
      }
      if (
        typeof type !== 'string' ||
        !type.startsWith('response.') ||
        (currentEvent && currentEvent !== 'message' && type !== currentEvent)
      ) {
        failure = 'VALIDATION_ERROR';
        stopped = true;
        return;
      }
      const response = parsed['response'];
      const currentId = isPlainObject(response) ? response['id'] : undefined;
      if (currentId !== undefined) {
        if (
          typeof currentId !== 'string' ||
          !currentId ||
          (responseId !== undefined && responseId !== currentId)
        ) {
          failure = 'VALIDATION_ERROR';
          stopped = true;
          return;
        }
        responseId = currentId;
      }
      if (
        [
          'response.completed',
          'response.failed',
          'response.incomplete',
          'response.cancelled',
        ].includes(type)
      ) {
        stopped = true;
        if (
          !isPlainObject(response) ||
          type !== `response.${response['status']}` ||
          (responseId !== undefined && currentId !== responseId)
        ) {
          failure = 'VALIDATION_ERROR';
          return;
        }
        terminalResponse = response;
        return;
      }
      return;
    }
    consumeChunk(parsed);
  };

  const handleLine = (line: string): void => {
    if (line === '') {
      flushPendingData();
      currentEvent = '';
      return;
    }
    if (line.startsWith(':')) {
      metadataChars += line.length + 1;
      if (metadataChars > charLimit) {
        overLimit = true;
        stopped = true;
      }
      return;
    }
    if (line.startsWith('event:')) {
      const value = line.startsWith('event: ') ? line.slice(7) : line.slice(6);
      currentEvent = value.trim();
      // Named Responses deltas repeat the event name for every token. Their
      // framing is already bounded by maxLineChars and the raw stream cap.
      if (
        params.responses &&
        line.length <= 128 &&
        /^response\.[a-z_.]+$/.test(currentEvent)
      )
        return;
      metadataChars += line.length + 1;
      if (metadataChars > charLimit) {
        overLimit = true;
        stopped = true;
      }
      return;
    }
    if (line.startsWith('id:') || line.startsWith('retry:')) {
      metadataChars += line.length + 1;
      if (metadataChars > charLimit) {
        overLimit = true;
        stopped = true;
      }
      return;
    }
    if (line.startsWith('data:')) {
      const dataValue = line.startsWith('data: ')
        ? line.slice(6)
        : line.slice(5);
      if (currentEvent !== 'error' && dataValue.trim() === '[DONE]') {
        if (params.responses) {
          // Only a blank line commits a Responses event. A [DONE] marker
          // cannot complete a missing or unterminated response.completed.
          failure = 'VALIDATION_ERROR';
          stopped = true;
          return;
        }
        flushPendingData();
        if (stopped) return;
        doneSeen = true;
        stopped = true;
        return;
      }
      pendingData.push(dataValue);
      pendingDataChars += dataValue.length + 1;
      if (pendingDataChars > maxLineChars) {
        overLimit = true;
        stopped = true;
      }
      return;
    }

    // Any non-empty line that is neither a comment nor a standard SSE field is malformed.
    failure = 'VALIDATION_ERROR';
    stopped = true;
  };

  // Scan each decoded chunk once. Count only text through the terminal
  // frame, so a tail in the same transport chunk cannot alter it.
  const consumeText = async (text: string): Promise<void> => {
    let start = 0;
    for (let i = 0; i < text.length && !stopped; i++) {
      if (i > 0 && i % 16_384 === 0) {
        await yieldToTimers();
        if (params.signal?.aborted) {
          // The current chunk has not yet been appended to lineBuffer.
          if (
            (
              lineBuffer.slice(0, 5) + text.slice(start, i).slice(0, 5)
            ).startsWith('data:')
          )
            receivedContent = true;
          throw createAbortError();
        }
      }
      const ch = text[i];
      if (skipLf) {
        skipLf = false;
        if (ch === '\n') {
          appendSample(ch);
          start = i + 1;
          continue;
        }
      }
      if (ch !== '\n' && ch !== '\r') continue;
      appendSample(text.slice(start, i + 1));
      if (lineBuffer.length + i - start > maxLineChars) {
        overLimit = true;
        stopped = true;
      }
      if (stopped) return;
      const line = lineBuffer + text.slice(start, i);
      lineBuffer = '';
      skipLf = ch === '\r';
      start = i + 1;
      handleLine(line);
    }
    if (!stopped && start < text.length) {
      const tail = text.slice(start);
      appendSample(tail);
      if (lineBuffer.length + tail.length > maxLineChars) {
        overLimit = true;
        stopped = true;
      }
      if (!stopped) lineBuffer += tail;
    }
  };

  const consumeBytes = async (bytes: Uint8Array): Promise<void> => {
    if (!params.decoder) return;
    for (
      let from = 0;
      from < bytes.length && !stopped;
      from += DECODE_CHUNK_BYTES
    )
      await consumeText(
        params.decoder.decode(bytes.subarray(from, from + DECODE_CHUNK_BYTES), {
          stream: true,
        }),
      );
  };
  const hasPendingOutput = () =>
    pendingDataChars > 0 || lineBuffer.startsWith('data:');
  let streamDone = params.initialDone;
  try {
    await consumeText(params.initialText);
    if (params.initialBytes) await consumeBytes(params.initialBytes);
    while (!stopped && !streamDone && params.readChunk && params.decoder) {
      const { done, value } = await params.readChunk();
      if (done) {
        streamDone = true;
        await consumeText(params.decoder.decode());
        break;
      }
      await consumeBytes(value);
    }
    if (params.signal?.aborted) throw createAbortError();
  } catch (cause) {
    // A read can fail between the data line and its delimiter (or halfway
    // through the data line). Never replay an unclassified partial output.
    if (!receivedContent && !hasPendingOutput()) throw cause;
    throw interruptedOutput(cause);
  } finally {
    if (!streamDone) params.cancel?.();
  }
  if (!params.responses) {
    if (!stopped && lineBuffer.length) handleLine(lineBuffer);
    if (!stopped) flushPendingData();
  }

  const metadata: StreamMetadata = {
    reportedModelId: model,
    usage: extractUsage(usage),
  };
  // Keep the existing Chat text-only truncation repair. A tool fragment or
  // an unclassified pending frame must never trigger another dispatch.
  const truncated = () => ({
    kind: 'sse_over_limit' as const,
    receivedContent: params.responses || receivedToolCall || hasPendingOutput(),
    ...metadata,
  });
  if (overLimit) return truncated();
  if (terminalResponse !== undefined)
    return {
      kind: 'responses',
      response: terminalResponse,
      overLimit: JSON.stringify(terminalResponse).length > charLimit,
      receivedContent,
    };

  const choicesFinished = [...choices.values()].every(
    (choice) => choice.finishReason !== null,
  );
  if (failure || choices.size === 0 || (!doneSeen && !choicesFinished)) {
    // A first frame can break inside arguments before consumeChunk sees it.
    const toolFailure =
      !params.responses &&
      (receivedToolCall || hasChatToolCallPrefix(terminalRaw || rawSample));
    const sample = params.responses
      ? providerErrorFrame
        ? 'Responses error event'
        : 'Invalid Responses stream'
      : toolFailure
        ? 'Invalid Chat tool output'
        : failure && terminalRaw
          ? terminalRaw
          : rawSample;
    return {
      kind: 'sse_error',
      errorCode: failure ?? 'VALIDATION_ERROR',
      rawSample: sample.slice(0, charLimit),
      rawSampleTruncated: rawSampleTruncated || sample.length > charLimit,
      providerError: providerErrorFrame,
      receivedContent: receivedContent || toolFailure || hasPendingOutput(),
      ...metadata,
      ...(failureProviderStatus === undefined
        ? {}
        : { providerStatus: failureProviderStatus }),
    };
  }

  const reconstructed = serializeCompletion({
    id,
    created,
    model,
    systemFingerprint,
    choices,
    usage,
  });
  if (reconstructed.length > charLimit) return truncated();
  const firstChoice = [...choices.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, choice]) => choice)[0];
  const outputMetadata: ProviderOutputMetadata = {
    finishReason:
      firstChoice?.finishReason === 'stop' ||
      firstChoice?.finishReason === 'length' ||
      firstChoice?.finishReason === 'tool_calls' ||
      firstChoice?.finishReason === 'function_call' ||
      firstChoice?.finishReason === 'content_filter'
        ? firstChoice.finishReason
        : firstChoice?.finishReason == null
          ? 'unknown'
          : 'other',
    contentChannel:
      typeof firstChoice?.content === 'string' && firstChoice.content.trim()
        ? 'nonempty'
        : 'empty',
    toolCallCount:
      (firstChoice?.toolCalls.size ?? 0) === 0
        ? 'none'
        : firstChoice!.toolCalls.size === 1
          ? 'one'
          : 'multiple',
  };
  return {
    kind: 'sse_ok',
    text: reconstructed,
    outputMetadata,
  };
}

/**
 * Read a 2xx OpenAI-compatible response. Non-streaming Chat is JSON-only.
 * When streaming was requested or the endpoint uses Responses:
 * - `text/event-stream` is always parsed as SSE.
 * - `application/json` (or `+json`) falls back to bounded non-streaming JSON.
 * - Missing or generic `content-type` (e.g. `text/plain` in test doubles)
 *   sniffs the leading bytes without losing stream state.
 */
export async function readOpenAIStreamOrJsonResponse(params: {
  response: Response;
  signal?: AbortSignal;
  charLimit: number;
  statusMapper: (status: number) => ProviderErrorCode;
  responses?: boolean;
  jsonOnly?: boolean;
}): Promise<OpenAIResponseReadResult> {
  const {
    response,
    signal,
    charLimit,
    statusMapper,
    responses = false,
  } = params;
  const contentType = params.jsonOnly
    ? 'application/json'
    : (response.headers
        .get('content-type')
        ?.split(';', 1)[0]
        ?.trim()
        .toLowerCase() ?? '');
  const explicitSse = contentType === 'text/event-stream';
  const explicitJson =
    contentType === 'application/json' || contentType.endsWith('+json');

  const reader = response.body?.getReader() ?? null;
  if (!reader) {
    if (signal?.aborted) throw createAbortError();
    const fullText = await response.text();
    if (signal?.aborted) throw createAbortError();
    if (explicitSse || (!explicitJson && looksLikeSsePrefix(fullText))) {
      return consumeSseStream({
        initialText: fullText,
        responses,
        initialDone: true,
        cancel: null,
        readChunk: null,
        decoder: null,
        signal,
        charLimit,
        statusMapper,
      });
    }
    return boundedJson(fullText, charLimit, responses);
  }

  const decoder = new TextDecoder();
  const guarded = createSignalReader(reader, signal);
  try {
    if (explicitSse) {
      return await consumeSseStream({
        initialText: '',
        responses,
        initialDone: false,
        cancel: guarded.cancel,
        readChunk: guarded.read,
        decoder,
        signal,
        charLimit,
        statusMapper,
      });
    }
    if (explicitJson) {
      return await readRemainingBoundedText(
        '',
        responses,
        false,
        guarded.cancel,
        guarded.read,
        decoder,
        charLimit,
      );
    }

    // Bound the ambiguous prelude independent of transport chunk size.
    // The undecoded tail goes to the selected parser, not the sniffer.
    let initialText = '';
    let initialDone = false;
    let initialBytes: Uint8Array | undefined;
    let candidateStart = 0;
    const prefixLimit = OPENAI_STREAM_MAX_RAW_CHARS + 1;
    while (!initialDone) {
      if (
        initialText.length - candidateStart >= 8 ||
        initialText.length >= prefixLimit
      )
        break;
      let value = initialBytes!;
      if (value) initialBytes = undefined;
      else {
        const next = await guarded.read();
        if (next.done) {
          initialDone = true;
          initialText += decoder.decode();
          break;
        }
        value = next.value;
      }
      const head = value.subarray(
        0,
        Math.min(DECODE_CHUNK_BYTES, prefixLimit - initialText.length),
      );
      initialText += decoder.decode(head, { stream: true });
      while (
        candidateStart < initialText.length &&
        /[\t\n\r ]/u.test(initialText[candidateStart]!)
      )
        candidateStart++;
      if (head.length < value.length)
        initialBytes = value.subarray(head.length);
    }

    if (looksLikeSsePrefix(initialText.slice(0, prefixLimit))) {
      return await consumeSseStream({
        initialText,
        responses,
        initialDone,
        ...(initialBytes ? { initialBytes } : {}),
        cancel: guarded.cancel,
        readChunk: guarded.read,
        decoder,
        signal,
        charLimit,
        statusMapper,
      });
    }

    return await readRemainingBoundedText(
      initialText,
      responses,
      initialDone,
      guarded.cancel,
      guarded.read,
      decoder,
      charLimit,
      initialBytes,
    );
  } catch (error) {
    guarded.cancel();
    throw error;
  } finally {
    guarded.dispose();
  }
}
