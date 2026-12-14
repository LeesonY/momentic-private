const TRANSIENT_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
  'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
]);
const TRANSIENT_TIMEOUT_CODES = new Set([
  'ECONNABORTED',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);
const TRANSIENT_CONNECT_TIMEOUT_CODES = new Set([
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const MAX_CAUSE_DEPTH = 8;

function codeOf(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  try {
    const record = value as { code?: unknown; message?: unknown };
    if (typeof record.code === 'string') return record.code;
    if (
      typeof record.message === 'string' &&
      /^[A-Z][A-Z0-9_]+$/.test(record.message)
    )
      return record.message;
  } catch {
    return null;
  }
  return null;
}

function hasCauseCode(error: unknown, codes: ReadonlySet<string>): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    const code = codeOf(current);
    if (code && codes.has(code)) return true;
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      return false;
    }
  }
  return false;
}

/** True only for allowlisted connect/reset/TLS failures, not timeouts. */
function transientConnectFailure(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    const code = codeOf(current);
    if (code && TRANSIENT_CONNECT_CODES.has(code)) return true;
    if (code === 'UND_ERR_SOCKET') {
      try {
        return (
          (current as { socket?: { bytesRead?: unknown } }).socket
            ?.bytesRead === 0
        );
      } catch {
        return false;
      }
    }
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      return false;
    }
  }
  return false;
}

/** Map adapter failures to constant codes; mark only pre-response network faults. */
export function providerTransportError(
  error: unknown,
  signal: AbortSignal,
  responseReceived: boolean,
): Error {
  const partial = responseReceived && hasPartialProviderOutput(error);
  const cause = partial && error instanceof Error ? error.cause : undefined;
  const aborted =
    signal.aborted ||
    (error instanceof Error && error.name === 'AbortError') ||
    (cause instanceof Error && cause.name === 'AbortError');
  const connectTimeout =
    !responseReceived && hasCauseCode(error, TRANSIENT_CONNECT_TIMEOUT_CODES);
  const timeout =
    aborted ||
    codeOf(error) === 'MODEL_TIMEOUT' ||
    codeOf(cause) === 'MODEL_TIMEOUT' ||
    (hasCauseCode(error, TRANSIENT_TIMEOUT_CODES) && !connectTimeout);
  const mapped = Object.assign(
    new Error(timeout ? 'MODEL_TIMEOUT' : 'SERVICE_UNAVAILABLE'),
    { code: timeout ? 'MODEL_TIMEOUT' : 'SERVICE_UNAVAILABLE' },
    partial ? { receivedContent: true } : {},
  );
  if (
    !timeout &&
    !responseReceived &&
    (connectTimeout || transientConnectFailure(error))
  )
    Object.assign(mapped, { retryableTransport: true });
  return mapped;
}

export function hasPartialProviderOutput(error: unknown): boolean {
  return (
    error instanceof Error &&
    'receivedContent' in error &&
    error.receivedContent === true
  );
}

export function isRetryableProviderTransportError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  try {
    const value = error as { code?: unknown; retryableTransport?: unknown };
    return (
      value.code === 'SERVICE_UNAVAILABLE' && value.retryableTransport === true
    );
  } catch {
    return false;
  }
}
