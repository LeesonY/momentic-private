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
    }
  | {
      readonly kind: 'sse_ok';
      readonly text: string;
      readonly outputMetadata: ProviderOutputMetadata;
    }
  | ({ readonly kind: 'sse_over_limit' } & StreamMetadata)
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

function embeddedStatus(errorValue: unknown): number | undefined {
  if (!isPlainObject(errorValue)) return undefined;
  const status = errorValue['status'] ?? errorValue['http_status'];
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 600
    ? status
    : undefined;
}

function mapEmbeddedErrorCode(
  errorValue: unknown,
  statusMapper: (status: number) => ProviderErrorCode,
): Exclude<ProviderErrorCode, null> {
  const status = embeddedStatus(errorValue);
  if (status !== undefined) {
    const mapped = statusMapper(status);
    if (mapped) return mapped;
  }
  if (isPlainObject(errorValue) && typeof errorValue['code'] === 'string') {
    const code = errorValue['code'].toLowerCase();
    if (
      ['rate_limit_exceeded', 'rate_limited', 'too_many_requests'].includes(
        code,
      )
    )
      return 'RATE_LIMITED';
    if (['timeout', 'model_timeout', 'request_timeout'].includes(code))
      return 'MODEL_TIMEOUT';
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

async function readRemainingBoundedText(
  initialText: string,
  streamDone: boolean,
  cancel: () => void,
  readChunk: () => Promise<ByteReadResult>,
  decoder: Utf8Decoder,
  charLimit: number,
  initialBytes?: Uint8Array,
): Promise<{ text: string; overLimit: boolean }> {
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
    return { text: text.slice(0, charLimit), overLimit: true };
  };
  if (text.length > charLimit || (initialBytes && !append(initialBytes)))
    return limit();
  if (!streamDone) {
    for (;;) {
      const { done, value } = await readChunk();
      if (done) break;
      if (!append(value)) return limit();
    }
    text += decoder.decode();
  }
  return text.length > charLimit
    ? { text: text.slice(0, charLimit), overLimit: true }
    : { text, overLimit: false };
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
}): Promise<OpenAIResponseReadResult> {
  const { charLimit, statusMapper } = params;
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
    if (parsed['error'] !== undefined && parsed['error'] !== null) {
      providerErrorFrame = true;
      failureProviderStatus = embeddedStatus(parsed['error']);
      failure = mapEmbeddedErrorCode(parsed['error'], statusMapper);
      stopped = true;
      return;
    }
    const rawChoices = parsed['choices'];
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
                receivedContent = true;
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
                  receivedContent = true;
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
                  if (fnArgs.length) receivedContent = true;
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

  const flushPendingData = (): void => {
    if (!pendingData.length) return;
    const joined = pendingData.join('\n');
    terminalRaw = joined;
    pendingData = [];
    pendingDataChars = 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(joined);
    } catch {
      if (currentEvent !== 'error') {
        failure = 'VALIDATION_ERROR';
        stopped = true;
        return;
      }
    }
    // Event fields apply to the whole frame regardless of line order.
    if (currentEvent === 'error') {
      providerErrorFrame = true;
      const inner = isPlainObject(parsed)
        ? (parsed['error'] ?? parsed)
        : parsed;
      failureProviderStatus = embeddedStatus(inner);
      failure = mapEmbeddedErrorCode(inner, statusMapper);
      stopped = true;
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
        if (params.signal?.aborted) throw createAbortError();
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
  let streamDone = params.initialDone;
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
  if (!streamDone) params.cancel?.();
  if (params.signal?.aborted) throw createAbortError();
  if (!stopped && lineBuffer.length) handleLine(lineBuffer);
  if (!stopped) flushPendingData();

  const metadata: StreamMetadata = {
    reportedModelId: model,
    usage: extractUsage(usage),
  };
  if (overLimit) return { kind: 'sse_over_limit', ...metadata };

  const choicesFinished = [...choices.values()].every(
    (choice) => choice.finishReason !== null,
  );
  if (failure || choices.size === 0 || (!doneSeen && !choicesFinished)) {
    // On a framed error retain the offending data, even after a long prefix.
    const sample = failure && terminalRaw ? terminalRaw : rawSample;
    return {
      kind: 'sse_error',
      errorCode: failure ?? 'VALIDATION_ERROR',
      rawSample: sample.slice(0, charLimit),
      rawSampleTruncated: rawSampleTruncated || sample.length > charLimit,
      providerError: providerErrorFrame,
      receivedContent,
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
  if (reconstructed.length > charLimit)
    return { kind: 'sse_over_limit', ...metadata };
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
 * Read a 2xx OpenAI-compatible response when streaming was requested.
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
}): Promise<OpenAIResponseReadResult> {
  const { response, signal, charLimit, statusMapper } = params;
  const contentType =
    response.headers
      .get('content-type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase() ?? '';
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
        initialDone: true,
        cancel: null,
        readChunk: null,
        decoder: null,
        signal,
        charLimit,
        statusMapper,
      });
    }
    if (fullText.length > charLimit) {
      return {
        kind: 'json',
        text: fullText.slice(0, charLimit),
        overLimit: true,
      };
    }
    return { kind: 'json', text: fullText, overLimit: false };
  }

  const decoder = new TextDecoder();
  const guarded = createSignalReader(reader, signal);
  try {
    if (explicitSse) {
      return await consumeSseStream({
        initialText: '',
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
      const bounded = await readRemainingBoundedText(
        '',
        false,
        guarded.cancel,
        guarded.read,
        decoder,
        charLimit,
      );
      return {
        kind: 'json',
        text: bounded.text,
        overLimit: bounded.overLimit,
      };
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

    const bounded = await readRemainingBoundedText(
      initialText,
      initialDone,
      guarded.cancel,
      guarded.read,
      decoder,
      charLimit,
      initialBytes,
    );
    return {
      kind: 'json',
      text: bounded.text,
      overLimit: bounded.overLimit,
    };
  } catch (error) {
    guarded.cancel();
    throw error;
  } finally {
    guarded.dispose();
  }
}
