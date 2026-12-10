import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createGzip } from 'node:zlib';
import type { Artifact, TaskRecording } from '@localqa/contracts';
import {
  DEFAULT_JSON_SLICE_BUDGET_MS,
  serializeJsonArrayElementsChunked,
  type SerializedJsonChunks,
} from './chunked-json.js';

/** Compressed rrweb evidence cap for one task (contract in docs/02). */
export const MAX_RECORDING_COMPRESSED_BYTES = 20 * 1024 * 1024;

const JSON_ARRAY_OPEN = Buffer.from('[');
const JSON_ARRAY_COMMA = Buffer.from(',');
const JSON_ARRAY_CLOSE = Buffer.from(']');
const GZIP_WRITE_BATCH_BYTES = 65_536;

export interface PackedRrwebRecording {
  bytes: Buffer | null;
  status: 'available' | 'degraded' | 'missing';
  error: string | null;
  kept: number;
  lastTimestamp: number | null;
}

function lastEventTimestamp(
  list: readonly unknown[],
  count: number,
): number | null {
  for (let index = count - 1; index >= 0; index -= 1) {
    const item = list[index] as { timestamp?: unknown } | null;
    if (
      item &&
      typeof item === 'object' &&
      typeof item.timestamp === 'number' &&
      Number.isFinite(item.timestamp)
    )
      return item.timestamp;
  }
  return null;
}

/**
 * Stream-compress the first `count` pre-serialized JSON array elements on the
 * libuv thread pool. Aborts early and returns `null` as soon as compressed
 * output exceeds `maxBytes`, avoiding wasted CPU and large buffers.
 */
function gzipSerializedPrefix(
  serialized: readonly SerializedJsonChunks[],
  count: number,
  maxBytes: number,
  sliceBudgetMs = DEFAULT_JSON_SLICE_BUDGET_MS,
): Promise<Buffer | null> {
  if (!(maxBytes > 0)) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const gzip = createGzip();
    const outputChunks: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let abortedForLimit = false;
    let drainWake: (() => void) | null = null;

    const finishResolve = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      drainWake?.();
      drainWake = null;
      resolve(value);
    };

    const finishReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      drainWake?.();
      drainWake = null;
      reject(error);
    };

    gzip.on('data', (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.byteLength;
      if (outputBytes > maxBytes) {
        abortedForLimit = true;
        outputChunks.length = 0;
        gzip.destroy();
        finishResolve(null);
        return;
      }
      outputChunks.push(chunk);
    });

    gzip.on('error', (error: Error) => {
      if (abortedForLimit) return;
      finishReject(error);
    });

    gzip.on('end', () => {
      if (settled) return;
      if (outputBytes > maxBytes) {
        finishResolve(null);
        return;
      }
      finishResolve(
        outputChunks.length === 1
          ? outputChunks[0]!
          : Buffer.concat(outputChunks, outputBytes),
      );
    });

    gzip.on('close', () => {
      if (!settled) {
        if (abortedForLimit) finishResolve(null);
        else finishReject(new Error('gzip stream closed unexpectedly'));
      }
    });

    void (async () => {
      let sliceStart = performance.now();
      let batch: Buffer[] = [];
      let batchBytes = 0;

      const yieldIfBudgetExceeded = async (): Promise<void> => {
        if (performance.now() - sliceStart >= sliceBudgetMs) {
          await new Promise<void>((res) => {
            setImmediate(res);
          });
          sliceStart = performance.now();
        }
      };

      const writeNow = async (buf: Buffer): Promise<boolean> => {
        if (settled || gzip.destroyed) return false;
        const ok = gzip.write(buf);
        if (!ok) {
          await new Promise<void>((res) => {
            if (settled || gzip.destroyed) {
              res();
              return;
            }
            const onDrain = (): void => {
              drainWake = null;
              res();
            };
            drainWake = () => {
              gzip.off('drain', onDrain);
              res();
            };
            gzip.once('drain', onDrain);
          });
          sliceStart = performance.now();
          return !settled && !gzip.destroyed;
        }
        await yieldIfBudgetExceeded();
        return !settled && !gzip.destroyed;
      };

      const flushBatch = async (): Promise<boolean> => {
        if (batchBytes === 0) return !settled && !gzip.destroyed;
        const chunk =
          batch.length === 1 ? batch[0]! : Buffer.concat(batch, batchBytes);
        batch = [];
        batchBytes = 0;
        return writeNow(chunk);
      };

      const enqueue = async (buf: Buffer): Promise<boolean> => {
        if (settled || gzip.destroyed) return false;
        if (buf.byteLength >= GZIP_WRITE_BATCH_BYTES) {
          if (!(await flushBatch())) return false;
          return writeNow(buf);
        }
        if (batchBytes + buf.byteLength > GZIP_WRITE_BATCH_BYTES) {
          if (!(await flushBatch())) return false;
        }
        batch.push(buf);
        batchBytes += buf.byteLength;
        return true;
      };

      try {
        if (!(await enqueue(JSON_ARRAY_OPEN))) return;
        for (let index = 0; index < count; index += 1) {
          if (settled || gzip.destroyed) return;
          if (index > 0 && !(await enqueue(JSON_ARRAY_COMMA))) return;
          const entry = serialized[index]!;
          if (Buffer.isBuffer(entry)) {
            if (!(await enqueue(entry))) return;
          } else {
            for (let part = 0; part < entry.length; part += 1) {
              if (!(await enqueue(entry[part]!))) return;
            }
          }
          if ((index & 255) === 255) {
            await yieldIfBudgetExceeded();
          }
        }
        if (!(await enqueue(JSON_ARRAY_CLOSE))) return;
        if (!(await flushBatch())) return;
        if (!settled && !gzip.destroyed) {
          gzip.end();
        }
      } catch (error) {
        if (!abortedForLimit) {
          gzip.destroy();
          finishReject(error);
        }
      }
    })();
  });
}

/**
 * Gzip a task's rrweb event stream asynchronously without blocking the event
 * loop. Replay needs the earliest full snapshot, so an over-limit stream keeps
 * its earliest events and drops the tail.
 */
export async function packRrwebRecording(
  events: readonly unknown[],
  maxBytes = MAX_RECORDING_COMPRESSED_BYTES,
): Promise<PackedRrwebRecording> {
  if (events.length === 0)
    return {
      bytes: null,
      status: 'missing',
      error: null,
      kept: 0,
      lastTimestamp: null,
    };
  // Serialize each event once with time-sliced event-loop yielding so binary
  // search truncation reuses the encoded UTF-8 chunks with zero re-serialization.
  const serialized = await serializeJsonArrayElementsChunked(events);
  const whole = await gzipSerializedPrefix(serialized, events.length, maxBytes);
  if (whole !== null)
    return {
      bytes: whole,
      status: 'available',
      error: null,
      kept: events.length,
      lastTimestamp: lastEventTimestamp(events, events.length),
    };
  // Binary search the largest prefix (1..events.length-1) that still fits.
  let low = 0;
  let high = events.length - 2;
  let kept = 0;
  let bytes: Buffer | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = await gzipSerializedPrefix(
      serialized,
      middle + 1,
      maxBytes,
    );
    if (candidate !== null) {
      kept = middle + 1;
      bytes = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  if (!bytes)
    return {
      bytes: null,
      status: 'degraded',
      error: `rrweb recording exceeded ${maxBytes} bytes; not even the first event fit and nothing was saved.`,
      kept: 0,
      lastTimestamp: null,
    };
  return {
    bytes,
    status: 'degraded',
    error: `rrweb recording exceeded ${maxBytes} bytes; saved the earliest ${kept} of ${events.length} events.`,
    kept,
    lastTimestamp: lastEventTimestamp(events, kept),
  };
}

export function recordingArtifact(input: {
  projectId: string;
  runId: string;
  taskId: string;
  caseId: string | null;
  kind: 'rrweb' | 'rrweb_assets' | 'console' | 'network';
  bytes: Uint8Array;
  status: 'available' | 'degraded';
  error: string | null;
}): Artifact {
  const id = randomUUID();
  return {
    id,
    projectId: input.projectId,
    runId: input.runId,
    kind: input.kind,
    status: input.status,
    bytes: input.bytes.byteLength,
    sha256: createHash('sha256').update(input.bytes).digest('hex'),
    contentUrl: `/api/v1/artifacts/${id}/content`,
    redaction: 'applied',
    error: input.error,
    createdAt: new Date().toISOString(),
    taskId: input.taskId,
    stepId: null,
    caseId: input.caseId,
    snapshotId: null,
  };
}

export function missingRecording(taskId: string, error: string): TaskRecording {
  return {
    taskId,
    status: 'missing',
    rrwebArtifactId: null,
    consoleArtifactId: null,
    networkArtifactId: null,
    startedAt: null,
    endedAt: null,
    viewport: null,
    error,
  };
}
