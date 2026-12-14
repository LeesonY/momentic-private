import { setTimeout as delay } from 'node:timers/promises';
import { DomainError } from '@localqa/domain';
import { hasPartialProviderOutput } from '@localqa/model-gateway';

/**
 * Default short backoff schedule (ms) for transient read-only model failures
 * in browser execution tasks (explorer/executor/reproducer).
 */
export const DEFAULT_TRANSIENT_MODEL_RETRY_DELAYS_MS: readonly number[] =
  Object.freeze([5_000, 15_000]);

const MAX_TRANSIENT_MODEL_RETRIES = 2;
const MAX_TRANSIENT_MODEL_RETRY_DELAY_MS = 60_000;

/** A timed-out call already spent its whole deadline: retry it at most once. */
export const MAX_MODEL_TIMEOUT_RETRIES = 1;

/**
 * Back-off plus retried attempts of one logical call stay within this window,
 * measured from the end of the first attempt.
 */
export const TRANSIENT_MODEL_RETRY_WINDOW_MS = 180_000;

/**
 * The decide deadline at default effort (`modelCallTimeoutMs('decide')`). The
 * worker does not see a profile's effort, so this is the assumed length of a
 * retried attempt until a timeout reveals the real deadline; the window is
 * still enforced on the attempt itself.
 */
export const MIN_DECIDE_CALL_TIMEOUT_MS = 60_000;

/**
 * BoundModel uses `timeoutMs >= 60_000`, `delaysMs = [2000, 4000]`, and
 * `MIN_RETRY_REMAINING_MS = 10_000` for decide calls. Any true HTTP
 * 429/502/503/504 whose first attempt finished under 48s must have been
 * retried by the gateway (`providerCalls >= repairCount + 2`).
 */
export const GATEWAY_HTTP_RETRY_LATENCY_GUARD_MS = 48_000;

export interface TransientModelCallRecord {
  readonly requestResult: string;
  readonly errorCode: string | null;
  readonly providerStatus?: number;
  readonly receivedContent?: boolean;
  readonly providerRetriesExhausted?: boolean;
  readonly providerFailureSource?:
    'upstream_error' | 'http' | 'invalid_stream' | 'transport';
  readonly providerCalls?: number;
  readonly repairCount?: number;
  readonly rawOutput?: string;
  readonly latencyMs?: number;
}

export interface TransientModelOutageFailure {
  readonly code: string;
  readonly outcome?: string;
}

export interface TransientModelRetryEvent {
  readonly attempt: number;
  readonly delayMs: number;
  readonly code: string;
}

export interface TransientModelRetryContext {
  readonly delaysMs: readonly number[];
  readonly canRetryWait: (delayMs: number) => boolean;
  readonly deferOutage: (
    failure: TransientModelOutageFailure,
  ) => Promise<boolean>;
  /** Estimated run active-time budget left (ms), or null when unknown. */
  readonly runDeadlineRemainingMs?: () => number | null;
  readonly onRetryScheduled?: (
    event: TransientModelRetryEvent & { readonly stage: 'decide' | 'report' },
  ) => void;
}

export type TransientModelRetryOutcome<T> =
  | {
      readonly status: 'record';
      readonly record: T;
      readonly attempts: number;
    }
  | {
      readonly status: 'deferred';
      readonly record: T;
      readonly attempts: number;
    };

export function validateTransientModelRetryDelays(
  delays: readonly number[] | undefined,
): readonly number[] {
  if (delays === undefined) return DEFAULT_TRANSIENT_MODEL_RETRY_DELAYS_MS;
  if (
    !Array.isArray(delays) ||
    delays.length > MAX_TRANSIENT_MODEL_RETRIES ||
    delays.some(
      (value) =>
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > MAX_TRANSIENT_MODEL_RETRY_DELAY_MS,
    )
  ) {
    throw new DomainError('VALIDATION_ERROR');
  }
  return Object.freeze([...delays]);
}

/**
 * The run's active-time budget left, estimated from the work snapshot: active
 * time accrues at least at wall-clock speed while this task runs, so the time
 * since the lease was claimed is subtracted. Null when the run carries no
 * budget (never a reason to stop retrying).
 */
export function runActiveTimeRemainingMs(
  run: {
    readonly budgetUsed?: { readonly activeSeconds?: unknown } | null;
    readonly effectiveConfig?: {
      readonly budget?: { readonly maxActiveSeconds?: unknown } | null;
    } | null;
  },
  sinceMs: number,
  nowMs: number = Date.now(),
): number | null {
  const used = run.budgetUsed?.activeSeconds;
  const limit = run.effectiveConfig?.budget?.maxActiveSeconds;
  if (
    typeof used !== 'number' ||
    typeof limit !== 'number' ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit)
  )
    return null;
  return (limit - used) * 1000 - Math.max(0, nowMs - sinceMs);
}

/**
 * Identifies transient model failures that the gateway did not fully recover:
 * - `MODEL_TIMEOUT` (no HTTP error status)
 * - SSE HTTP 200 embedded `SERVICE_UNAVAILABLE` / `RATE_LIMITED`
 * - one additional bounded retry for a gateway-exhausted upstream error
 *
 * Strictly excludes gateway-retried HTTP 429/502/503/504, slow HTTP
 * 429/502/503/504, HTTP 500/524, pre-response connection errors and
 * mid-stream disconnects (`rawOutput` empty), and circuit-blocked or preflight
 * records (`providerCalls === 0`).
 */
function isGatewayExhaustedUpstreamFailure(
  record: TransientModelCallRecord,
): boolean {
  return (
    record.errorCode === 'SERVICE_UNAVAILABLE' &&
    record.providerFailureSource === 'upstream_error' &&
    record.providerStatus === undefined &&
    record.providerRetriesExhausted === true &&
    !record.receivedContent &&
    (record.providerCalls ?? 0) > (record.repairCount ?? 0) + 1
  );
}

export function isRetryableTransientModelRecord(
  record: TransientModelCallRecord,
): boolean {
  if (record.receivedContent || !failed(record)) return false;
  const { errorCode, providerStatus } = record;
  if (errorCode === 'MODEL_TIMEOUT') return providerStatus === undefined;
  if (errorCode !== 'SERVICE_UNAVAILABLE' && errorCode !== 'RATE_LIMITED')
    return false;
  const repairCount =
    typeof record.repairCount === 'number' &&
    Number.isSafeInteger(record.repairCount) &&
    record.repairCount >= 0
      ? record.repairCount
      : 0;
  const gatewayExhaustedUpstream = isGatewayExhaustedUpstreamFailure(record);
  if (!gatewayExhaustedUpstream && record.providerCalls !== repairCount + 1)
    return false;
  if (
    typeof record.rawOutput !== 'string' ||
    record.rawOutput.trim().length === 0
  )
    return false;
  if (providerStatus === undefined || providerStatus === 200) return true;
  const matchesEmbeddedStatus =
    errorCode === 'RATE_LIMITED'
      ? providerStatus === 429
      : providerStatus === 502 ||
        providerStatus === 503 ||
        providerStatus === 504;
  if (!matchesEmbeddedStatus) return false;
  if (
    record.latencyMs !== undefined &&
    (!Number.isFinite(record.latencyMs) ||
      record.latencyMs >= GATEWAY_HTTP_RETRY_LATENCY_GUARD_MS)
  ) {
    return false;
  }
  return true;
}

export async function sleepWithAbort(
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new DomainError('CANCELLED');
  if (ms <= 0) return;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (signal.aborted) throw new DomainError('CANCELLED');
    throw error;
  }
}

function failed(record: TransientModelCallRecord): boolean {
  return record.requestResult !== 'ok' && record.requestResult !== 'repaired';
}

function isCancellation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'CANCELLED' || code === 'USER_CANCELLED';
}

export async function runWithTransientModelRetry<
  T extends TransientModelCallRecord,
>(options: {
  /** `signal` is the task signal, plus the window cap on a retried attempt. */
  invoke: (attempt: number, signal: AbortSignal) => Promise<T>;
  signal: AbortSignal;
  delaysMs?: readonly number[];
  canRetryWait?: (delayMs: number) => boolean;
  onModelOutage?: (failure: TransientModelOutageFailure) => Promise<boolean>;
  failureOutcome?: (record: T) => string;
  /** Estimated run active-time budget left (ms), or null when unknown. */
  runDeadlineRemainingMs?: () => number | null;
  /**
   * Keep the last failure that reached the provider when a retry never did
   * (an open breaker refused it): the original code, not the refusal's.
   */
  keepProviderFailure?: boolean;
  /** Assumed length of a retried attempt before a timeout reveals it. */
  callTimeoutMs?: number;
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  onRetryScheduled?: (event: TransientModelRetryEvent) => void;
}): Promise<TransientModelRetryOutcome<T>> {
  const delays = options.delaysMs ?? DEFAULT_TRANSIENT_MODEL_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? sleepWithAbort;
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? TRANSIENT_MODEL_RETRY_WINDOW_MS;
  let callTimeoutMs = options.callTimeoutMs ?? MIN_DECIDE_CALL_TIMEOUT_MS;
  let attempt = 0;
  let timeoutRetries = 0;
  let windowStartedAt = 0;
  let gatewayExhaustedRecoveryUsed = false;
  let previous: T | null = null;

  while (true) {
    if (options.signal.aborted) throw new DomainError('CANCELLED');
    let record: T;
    if (previous === null) {
      record = await options.invoke(attempt, options.signal);
      windowStartedAt = now();
    } else {
      // Keep the original cause at the window deadline. Partial output on
      // the interrupted retry must still prevent any outer replay.
      const original = previous;
      const expired = (partial: boolean): TransientModelRetryOutcome<T> => ({
        status: 'record',
        record: partial ? { ...original, receivedContent: true } : original,
        attempts: attempt + 1,
      });
      const cap = new AbortController();
      const timer = setTimeout(
        () => cap.abort(),
        Math.max(0, windowMs - (now() - windowStartedAt)),
      );
      try {
        record = await options.invoke(
          attempt,
          AbortSignal.any([options.signal, cap.signal]),
        );
      } catch (error) {
        if (
          !options.signal.aborted &&
          cap.signal.aborted &&
          isCancellation(error)
        )
          return expired(hasPartialProviderOutput(error));
        throw error;
      } finally {
        clearTimeout(timer);
      }
      if (!options.signal.aborted && cap.signal.aborted)
        return expired(record.receivedContent === true);
    }
    if (options.signal.aborted) throw new DomainError('CANCELLED');

    const attempts = attempt + 1;
    if (record.receivedContent) return { status: 'record', record, attempts };
    const breakerWait =
      record.requestResult === 'unavailable' &&
      record.errorCode === 'SERVICE_UNAVAILABLE' &&
      record.providerCalls === 0;
    if (
      previous !== null &&
      options.keepProviderFailure &&
      record.providerCalls === 0 &&
      failed(record)
    )
      record = previous;
    if (
      gatewayExhaustedRecoveryUsed ||
      attempt >= delays.length ||
      (!breakerWait && !isRetryableTransientModelRecord(record))
    )
      return { status: 'record', record, attempts };
    gatewayExhaustedRecoveryUsed = isGatewayExhaustedUpstreamFailure(record);

    const code = record.errorCode!;
    const timedOut = code === 'MODEL_TIMEOUT';
    if (timedOut) {
      if (timeoutRetries >= MAX_MODEL_TIMEOUT_RETRIES)
        return { status: 'record', record, attempts };
      // A timed-out attempt ran to its deadline: that is the next one's too.
      if (
        typeof record.latencyMs === 'number' &&
        Number.isFinite(record.latencyMs)
      )
        callTimeoutMs = Math.max(callTimeoutMs, record.latencyMs);
    }
    const delayMs = delays[attempt]!;
    // Back-off plus the next attempt must fit in the window.
    if (now() - windowStartedAt + delayMs + callTimeoutMs > windowMs)
      return { status: 'record', record, attempts };
    // The back-off counts against active run time for every transient error.
    // A timeout also needs enough remaining budget for another full call.
    const remainingMs = options.runDeadlineRemainingMs?.() ?? null;
    const requiredMs = delayMs + (timedOut ? callTimeoutMs : 0);
    if (remainingMs !== null && remainingMs < requiredMs)
      return { status: 'record', record, attempts };
    if (options.canRetryWait && !options.canRetryWait(delayMs))
      return { status: 'record', record, attempts };

    if (code === 'SERVICE_UNAVAILABLE' && options.onModelOutage) {
      const outcome = options.failureOutcome?.(record) ?? record.requestResult;
      if (await options.onModelOutage({ code, outcome }))
        return { status: 'deferred', record, attempts };
      if (options.signal.aborted) throw new DomainError('CANCELLED');
    }

    options.onRetryScheduled?.({ attempt: attempts, delayMs, code });

    await sleep(delayMs, options.signal);
    if (options.signal.aborted) throw new DomainError('CANCELLED');
    if (timedOut) timeoutRetries += 1;
    previous = record;
    attempt += 1;
  }
}
