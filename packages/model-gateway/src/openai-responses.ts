import type { ProviderResponse, ProviderUsage } from './adapter.js';
import { redactText } from './redact.js';
import { embeddedStatus, mapEmbeddedErrorCode } from './openai-stream.js';

// Only a full Responses endpoint opts in. A base URL keeps Chat Completions,
// including when a provider rejects a request. Never retry on another route.
export function isResponsesEndpoint(endpoint: string): boolean {
  return new URL(endpoint).pathname.replace(/\/+$/, '') === '/v1/responses';
}

type Row = Record<string, unknown>;
function object(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function usageOf(value: unknown): ProviderUsage | null {
  if (!object(value)) return null;
  const { input_tokens: inputTokens, output_tokens: outputTokens } = value;
  return typeof inputTokens === 'number' &&
    Number.isSafeInteger(inputTokens) &&
    inputTokens >= 0 &&
    typeof outputTokens === 'number' &&
    Number.isSafeInteger(outputTokens) &&
    outputTokens >= 0
    ? { inputTokens, outputTokens }
    : null;
}

/** Both JSON and SSE end in the same response object. Only carry assistant
 * output into the existing decision/tool validation path. Do not retain the
 * echoed request, reasoning items, encrypted state or any partial arguments. */
export function decodeResponsesOutput(
  payload: string | Row,
  apiKey: string,
  httpStatus: number,
  statusMapper: (status: number) => ProviderResponse['errorCode'],
  receivedContent = false,
  overLimit = false,
): ProviderResponse {
  const failure: ProviderResponse = {
    httpStatus,
    raw: '',
    logSample: 'Invalid Responses output',
    errorCode: 'VALIDATION_ERROR',
    reportedModelId: null,
    usage: null,
  };
  let response: unknown;
  try {
    response = typeof payload === 'string' ? JSON.parse(payload) : payload;
  } catch {
    // A clean transport EOF can still cut off a tool call inside its JSON.
    if (typeof payload === 'string' && payload.trim())
      failure.receivedContent = true;
    return failure;
  }
  if (!object(response)) return { ...failure, receivedContent: true };
  failure.usage = usageOf(response['usage']);
  if (overLimit)
    return {
      ...failure,
      receivedContent: true,
      errorCode: 'MODEL_OUTPUT_TRUNCATED',
      logSample: 'Responses output exceeded the size limit',
    };
  const {
    status,
    output,
    model,
    error,
    incomplete_details: details,
  } = response;
  if (receivedContent || (Array.isArray(output) && output.length > 0))
    failure.receivedContent = true;
  if (model != null) {
    if (
      typeof model !== 'string' ||
      !/^[a-zA-Z0-9_.:/@+-]{1,200}$/.test(model) ||
      redactText(model, [apiKey]) !== model
    )
      return failure;
    failure.reportedModelId = model;
  }
  if (error != null || status === 'failed') {
    if (!object(error)) return failure;
    const providerStatus = embeddedStatus(error);
    return {
      ...failure,
      logSample: 'Responses upstream error',
      failureSource: 'upstream_error',
      errorCode: mapEmbeddedErrorCode(error, statusMapper, true),
      ...(providerStatus === undefined ? {} : { providerStatus }),
    };
  }
  if (
    status === 'incomplete' &&
    object(details) &&
    details['reason'] === 'max_output_tokens'
  )
    return {
      ...failure,
      errorCode: 'MODEL_OUTPUT_TRUNCATED',
      logSample: 'Responses output token limit',
    };
  if (response['object'] !== undefined && response['object'] !== 'response')
    return failure;
  if (status !== 'completed' || !Array.isArray(output) || details != null)
    return failure;

  const texts: string[] = [];
  const calls = [];
  const ids = new Set<string>();
  for (const item of output) {
    if (!object(item)) return failure;
    if (item['status'] !== undefined && item['status'] !== 'completed')
      return failure;
    if (item['type'] === 'reasoning') continue;
    if (item['type'] === 'function_call') {
      const { call_id: id, name, arguments: args } = item;
      if (
        typeof id !== 'string' ||
        !id.trim() ||
        ids.has(id) ||
        typeof name !== 'string' ||
        !name.trim() ||
        typeof args !== 'string'
      )
        return failure;
      // A broken argument string must never fall through to the generic
      // completion envelope, even when the caller allows any object.
      try {
        if (!object(JSON.parse(args))) return failure;
      } catch {
        return failure;
      }
      ids.add(id);
      calls.push({ id, type: 'function', function: { name, arguments: args } });
      continue;
    }
    if (
      item['type'] !== 'message' ||
      item['role'] !== 'assistant' ||
      !Array.isArray(item['content'])
    )
      return failure;
    for (const part of item['content']) {
      if (
        !object(part) ||
        part['type'] !== 'output_text' ||
        typeof part['text'] !== 'string'
      )
        return failure;
      // A progress message cannot serve as the final JSON decision.
      if (item['phase'] !== 'commentary') texts.push(part['text']);
    }
  }
  const content = texts.join('');
  if (!content.trim() && !calls.length) return failure;
  const finishReason = calls.length ? 'tool_calls' : 'stop';
  const message = { content, ...(calls.length ? { tool_calls: calls } : {}) };
  return {
    httpStatus,
    errorCode: null,
    reportedModelId: failure.reportedModelId,
    usage: failure.usage,
    raw: JSON.stringify({
      choices: [{ finish_reason: finishReason, message }],
    }),
    logSample: '',
    outputMetadata: {
      finishReason,
      contentChannel: content.trim() ? 'nonempty' : 'empty',
      toolCallCount:
        calls.length === 0 ? 'none' : calls.length === 1 ? 'one' : 'multiple',
    },
  };
}
