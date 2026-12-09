import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseUnavailableError, StorageError } from '@localqa/storage';
import { DomainError } from '@localqa/domain';
import {
  heartbeatFailureStops,
  heartbeatLateDiagnostic,
  heartbeatSlowDiagnostic,
  HEARTBEAT_MIN_LEASE_REMAINING_RATIO,
  HEARTBEAT_SLOW_THRESHOLD_MS,
  Worker,
} from '../dist/index.js';

test('late heartbeats are diagnosed only when event-loop ticks exceed twice their planned cadence', () => {
  assert.equal(heartbeatLateDiagnostic('task-1', 1000, 1000, false), null);
  assert.equal(heartbeatLateDiagnostic('task-1', 1800, 1000, true), null);
  assert.deepEqual(heartbeatLateDiagnostic('task-1', 2500, 1000, false), {
    event: 'worker.heartbeat.late',
    taskId: 'task-1',
    actualIntervalMs: 2500,
    plannedIntervalMs: 1000,
    lateMs: 1500,
    heartbeatInFlight: false,
  });
});

test('slow heartbeat diagnostics report elapsed time and whether a result arrived', () => {
  assert.equal(HEARTBEAT_SLOW_THRESHOLD_MS, 10_000);
  assert.equal(heartbeatSlowDiagnostic('task-1', 9999, false), null);
  assert.deepEqual(heartbeatSlowDiagnostic('task-1', 12_345.6, false, true), {
    event: 'worker.heartbeat.slow',
    taskId: 'task-1',
    elapsedMs: 12_346,
    resultReceived: false,
    pending: true,
  });
  assert.deepEqual(heartbeatSlowDiagnostic('task-1', 10_001, true), {
    event: 'worker.heartbeat.slow',
    taskId: 'task-1',
    elapsedMs: 10_001,
    resultReceived: true,
    pending: false,
  });
});

test('a transient database failure does not stop a task while the lease has half its life left', () => {
  const blip = new DatabaseUnavailableError();
  assert.equal(heartbeatFailureStops(blip, 3_000, 45), false);
  assert.equal(heartbeatFailureStops(blip, 22_499, 45), false);
  assert.equal(heartbeatFailureStops(blip, 22_500, 45), true);
});

test('a definitive heartbeat answer stops the task at once', () => {
  for (const code of ['LEASE_EXPIRED', 'SCOPE_CHANGED', 'FORBIDDEN'])
    assert.equal(heartbeatFailureStops(new StorageError(code), 0, 45), true);
  assert.equal(heartbeatFailureStops(new Error('boom'), 0, 45), true);
});

test('a slow finish() or stop() keeps renewing the lease until it resolves; a heartbeat that meets the released lease is silent', async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const mode of ['finish', 'stop']) {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-hb-order-'));
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    let settling = false;
    let leaseReleased = false;
    let settled = false;
    let renewalsWhileSettling = 0;
    let rejectedAfterRelease = 0;
    let callsAfterSettled = 0;
    const settle = async () => {
      settling = true;
      // A related write is still pending: the RPC waits several heartbeat
      // intervals before its transaction releases the lease ...
      await sleep(60);
      leaseReleased = true;
      // ... and answers a moment later; beats in between meet the release.
      await sleep(30);
      settled = true;
    };
    try {
      const worker = new Worker({
        runtime: {
          async claim() {
            return {
              task: { id: randomUUID(), role: 'planner' },
              fencingToken: 1,
              leaseToken: 'lease-1',
              contextVersion: 1,
            };
          },
          async work() {
            if (mode === 'stop') throw new DomainError('MODEL_TIMEOUT');
            return {
              stage: 'preflight',
              task: { id: randomUUID(), role: 'planner' },
              run: {
                projectId: randomUUID(),
                id: randomUUID(),
                executionMode: 'smoke',
                effectiveConfig: {
                  authProfileVersion: null,
                  actionPolicy: 'non_submitting',
                  allowedOrigins: ['http://fixture.local'],
                  budget: { maxActionsPerCase: 4, maxPages: 2, maxDepth: 1 },
                },
              },
            };
          },
          async requireAnonymousOrInput() {
            return true;
          },
          async heartbeat() {
            if (settled) callsAfterSettled += 1;
            if (leaseReleased) {
              rejectedAfterRelease += 1;
              throw new StorageError('LEASE_EXPIRED');
            }
            if (settling) renewalsWhileSettling += 1;
            return { contextVersion: 1, cancelRequested: false };
          },
          finish: settle,
          stop: settle,
        },
        browser: { async close() {} },
        scratch,
        heartbeatMs: 10,
      });
      assert.equal(await worker.once(), true);
      assert.ok(
        renewalsWhileSettling >= 2,
        `${mode}: the lease keeps renewing while ${mode}() waits (${renewalsWhileSettling})`,
      );
      assert.ok(
        rejectedAfterRelease >= 1,
        `${mode}: the fixture really let a heartbeat meet the released lease`,
      );
      assert.equal(
        callsAfterSettled,
        0,
        `${mode}: no heartbeat starts once ${mode}() has answered`,
      );
      assert.deepEqual(
        warnings.filter((line) => line.includes('worker.heartbeat.failed')),
        [],
        `${mode}: a LEASE_EXPIRED while settling is not reported as a failure`,
      );
    } finally {
      console.warn = originalWarn;
      rmSync(scratch, { recursive: true, force: true });
    }
  }
});

test('outside a settling RPC a LEASE_EXPIRED heartbeat still stops the task', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-hb-lost-'));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let stopped = false;
  try {
    const worker = new Worker({
      runtime: {
        async claim() {
          return {
            task: { id: randomUUID(), role: 'planner' },
            fencingToken: 1,
            leaseToken: 'lease-1',
            contextVersion: 1,
          };
        },
        async work() {
          // Long enough for a heartbeat to report the lost lease mid-work.
          await new Promise((resolve) => setTimeout(resolve, 60));
          throw new DomainError('CANCELLED');
        },
        async heartbeat() {
          throw new StorageError('LEASE_EXPIRED');
        },
        async stop() {
          stopped = true;
        },
      },
      browser: { async close() {} },
      scratch,
      heartbeatMs: 10,
    });
    assert.equal(await worker.once(), true);
    assert.equal(stopped, true);
    assert.ok(
      warnings.some(
        (line) =>
          line.includes('worker.heartbeat.failed') &&
          line.includes('LEASE_EXPIRED') &&
          line.includes('"stops":true'),
      ),
    );
  } finally {
    console.warn = originalWarn;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('P30 P1-1: heartbeatFailureStops uses real leaseRemainingMs safety threshold when provided and still stops immediately on non-transient errors', () => {
  assert.equal(HEARTBEAT_MIN_LEASE_REMAINING_RATIO, 0.25);
  const blip = new DatabaseUnavailableError();
  // 45s lease -> 11.25s safety threshold. Even if silentMs >= 22.5s, real lease
  // remaining above 11.25s must NOT stop the task.
  assert.equal(heartbeatFailureStops(blip, 30_000, 45, 30_000), false);
  assert.equal(heartbeatFailureStops(blip, 30_000, 45, 11_251), false);
  // Once real lease remaining reaches or falls below 25%, stop before expiry.
  assert.equal(heartbeatFailureStops(blip, 5_000, 45, 11_250), true);
  assert.equal(heartbeatFailureStops(blip, 5_000, 45, 0), true);
  assert.equal(heartbeatFailureStops(blip, 5_000, 45, -500), true);
  assert.equal(heartbeatFailureStops(blip, 5_000, 45, Number.NaN), true);
  assert.equal(heartbeatFailureStops(blip, 5_000, 0, 30_000), true);

  // Definitive lease/fencing errors ALWAYS stop immediately regardless of remaining lease.
  for (const code of [
    'LEASE_EXPIRED',
    'FENCING_TOKEN_MISMATCH',
    'TASK_NOT_ACTIVE',
    'SCOPE_CHANGED',
    'FORBIDDEN',
    'BUDGET_EXCEEDED',
  ]) {
    assert.equal(
      heartbeatFailureStops(new StorageError(code), 0, 45, 45_000),
      true,
      `${code} must stop immediately`,
    );
  }
});

async function runPlannerHeartbeatScenario({
  leaseSeconds = 1,
  heartbeatMs = 20,
  workDurationMs = 150,
  initialLeaseUntil,
  onHeartbeat,
}) {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p30-hb-'));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  const finishes = [];
  const stops = [];
  let heartbeats = 0;
  let abortedAt = null;
  let abortReason = null;
  try {
    const worker = new Worker({
      runtime: {
        async claim(seconds) {
          return {
            task: { id: randomUUID(), role: 'planner' },
            fencingToken: 1,
            leaseToken: 'lease-1',
            leaseUntil:
              initialLeaseUntil ??
              new Date(Date.now() + seconds * 1000).toISOString(),
            contextVersion: 1,
          };
        },
        async work() {
          return {
            stage: 'plan',
            task: { id: randomUUID(), role: 'planner' },
            run: {
              projectId: randomUUID(),
              id: randomUUID(),
              executionMode: 'smoke',
              effectiveConfig: {
                authProfileVersion: null,
                actionPolicy: 'non_submitting',
                allowedOrigins: ['http://fixture.local'],
                budget: { maxActionsPerCase: 4, maxPages: 2, maxDepth: 1 },
              },
            },
          };
        },
        async model(_proof, _role, _payload, _criterionId, signal) {
          await new Promise((resolve, reject) => {
            if (signal?.aborted) {
              abortedAt = Date.now();
              abortReason = signal.reason ?? null;
              reject(new DomainError('CANCELLED'));
              return;
            }
            const timer = setTimeout(resolve, workDurationMs);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                abortedAt = Date.now();
                abortReason = signal.reason ?? null;
                reject(new DomainError('CANCELLED'));
              },
              { once: true },
            );
          });
          return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
        },
        async heartbeat(proof, seconds) {
          heartbeats += 1;
          return onHeartbeat(heartbeats, proof, seconds);
        },
        async finish(_proof, result) {
          finishes.push(result);
        },
        async stop(_proof, reason, failure) {
          stops.push({ reason, failure });
        },
      },
      browser: { async close() {} },
      scratch,
      heartbeatMs,
      leaseSeconds,
    });
    assert.equal(await worker.once(), true);
    return {
      warnings,
      finishes,
      stops,
      heartbeats,
      abortedAt,
      abortReason,
    };
  } finally {
    console.warn = originalWarn;
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('P30 P1-1: Phase 1 lease renewal + Phase 2 lock-timeout deferral (validationDeferred) keeps task running to completion', async () => {
  const result = await runPlannerHeartbeatScenario({
    leaseSeconds: 1,
    heartbeatMs: 25,
    workDurationMs: 180,
    onHeartbeat(_count, proof, seconds) {
      return {
        leaseUntil: new Date(Date.now() + seconds * 1000).toISOString(),
        cancelRequested: false,
        contextVersion: proof.contextVersion,
        validationDeferred: true,
      };
    },
  });
  assert.ok(
    result.heartbeats >= 3,
    `expected >=3 heartbeats, got ${result.heartbeats}`,
  );
  assert.equal(
    result.abortedAt,
    null,
    'task must not abort on validationDeferred',
  );
  assert.equal(result.stops.length, 0);
  assert.equal(result.finishes.length, 1);
  const deferredLogs = result.warnings
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((entry) => entry?.event === 'worker.heartbeat.validation_deferred');
  assert.ok(deferredLogs.length >= 3);
  for (const entry of deferredLogs) {
    assert.equal(entry.stops, false);
    assert.equal(typeof entry.leaseUntil, 'string');
    assert.ok(entry.leaseRemainingMs > 250);
  }
  assert.equal(
    result.warnings.some((line) => line.includes('worker.heartbeat.failed')),
    false,
  );
});

test('P30 P1-1: renewed lease survives a subsequent transient DB failure while real lease remaining exceeds safety margin', async () => {
  const result = await runPlannerHeartbeatScenario({
    leaseSeconds: 2.5,
    heartbeatMs: 30,
    workDurationMs: 950,
    onHeartbeat(count, proof, seconds) {
      // Beat 1 renews with validationDeferred; beats 2-4 fail transiently (1 heartbeat
      // flight with retries), then beat 5 succeeds again before safety threshold.
      if (count === 1) {
        return {
          leaseUntil: new Date(Date.now() + seconds * 1000).toISOString(),
          cancelRequested: false,
          contextVersion: proof.contextVersion,
          validationDeferred: true,
        };
      }
      if (count <= 4) throw new DatabaseUnavailableError();
      return {
        leaseUntil: new Date(Date.now() + seconds * 1000).toISOString(),
        cancelRequested: false,
        contextVersion: proof.contextVersion,
      };
    },
  });
  assert.equal(
    result.abortedAt,
    null,
    'transient blip within real lease margin must not abort',
  );
  assert.equal(result.stops.length, 0);
  assert.equal(result.finishes.length, 1);
  const failedLogs = result.warnings
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((entry) => entry?.event === 'worker.heartbeat.failed');
  assert.ok(failedLogs.length >= 1);
  assert.equal(failedLogs[0].stops, false);
  assert.ok(failedLogs[0].leaseRemainingMs > 625);
});

test('P30 P1-1: real lease loss (LEASE_EXPIRED, FENCING_TOKEN_MISMATCH, TASK_NOT_ACTIVE) aborts immediately', async () => {
  for (const code of [
    'LEASE_EXPIRED',
    'FENCING_TOKEN_MISMATCH',
    'TASK_NOT_ACTIVE',
  ]) {
    const result = await runPlannerHeartbeatScenario({
      leaseSeconds: 45,
      heartbeatMs: 15,
      workDurationMs: 250,
      onHeartbeat() {
        throw new StorageError(code);
      },
    });
    assert.notEqual(result.abortedAt, null, `${code} must abort the task`);
    assert.equal(result.finishes.length, 0);
    assert.equal(result.stops.length, 1);
    assert.ok(
      result.warnings.some(
        (line) =>
          line.includes('worker.heartbeat.failed') &&
          line.includes(`"code":"${code}"`) &&
          line.includes('"stops":true'),
      ),
      `${code} must log stops=true`,
    );
  }
});

test('P30 P1-1: sustained renewal failures abort before real lease expiry to preserve fencing safety', async () => {
  const leaseSeconds = 0.6;
  const leaseUntilMs = Date.now() + leaseSeconds * 1000;
  const result = await runPlannerHeartbeatScenario({
    leaseSeconds,
    heartbeatMs: 25,
    workDurationMs: 2000,
    initialLeaseUntil: new Date(leaseUntilMs).toISOString(),
    onHeartbeat() {
      throw new DatabaseUnavailableError();
    },
  });
  assert.notEqual(
    result.abortedAt,
    null,
    'must abort once remaining lease drops below 25%',
  );
  assert.ok(
    result.abortedAt < leaseUntilMs,
    `fencing safety: abortedAt (${result.abortedAt}) must be strictly before leaseUntilMs (${leaseUntilMs})`,
  );
  assert.equal(result.finishes.length, 0);
  assert.equal(result.stops.length, 1);
  const failedLogs = result.warnings
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((entry) => entry?.event === 'worker.heartbeat.failed');
  assert.ok(failedLogs.some((entry) => entry.stops === true));
  const stoppingLog = failedLogs.find((entry) => entry.stops === true);
  assert.ok(stoppingLog.leaseRemainingMs <= leaseSeconds * 1000 * 0.25);
});

test('P30 P1-1: cancelRequested or contextVersion change aborts immediately even when validationDeferred is true', async () => {
  for (const variant of [
    {
      name: 'cancelRequested',
      reply: (proof) => ({
        leaseUntil: new Date(Date.now() + 45_000).toISOString(),
        cancelRequested: true,
        contextVersion: proof.contextVersion,
      }),
    },
    {
      name: 'contextVersion mismatch',
      reply: (proof) => ({
        leaseUntil: new Date(Date.now() + 45_000).toISOString(),
        cancelRequested: false,
        contextVersion: proof.contextVersion + 1,
      }),
    },
    {
      name: 'cancelRequested with validationDeferred',
      reply: (proof) => ({
        leaseUntil: new Date(Date.now() + 45_000).toISOString(),
        cancelRequested: true,
        contextVersion: proof.contextVersion,
        validationDeferred: true,
      }),
    },
    {
      name: 'contextVersion mismatch with validationDeferred',
      reply: (proof) => ({
        leaseUntil: new Date(Date.now() + 45_000).toISOString(),
        cancelRequested: false,
        contextVersion: proof.contextVersion + 1,
        validationDeferred: true,
      }),
    },
  ]) {
    const result = await runPlannerHeartbeatScenario({
      leaseSeconds: 45,
      heartbeatMs: 15,
      workDurationMs: 250,
      onHeartbeat(_count, proof) {
        return variant.reply(proof);
      },
    });
    assert.notEqual(
      result.abortedAt,
      null,
      `${variant.name} must abort immediately`,
    );
    assert.equal(result.finishes.length, 0);
    assert.equal(result.stops.length, 1);
  }
});

test('P30 P1-1: validationDeferred still aborts when real lease remaining is already at or below safety margin', async () => {
  const leaseSeconds = 45;
  const nearExpiry = new Date(Date.now() + 5_000).toISOString();
  const result = await runPlannerHeartbeatScenario({
    leaseSeconds,
    heartbeatMs: 15,
    workDurationMs: 250,
    initialLeaseUntil: nearExpiry,
    onHeartbeat(_count, proof) {
      return {
        leaseUntil: nearExpiry,
        cancelRequested: false,
        contextVersion: proof.contextVersion,
        validationDeferred: true,
      };
    },
  });
  assert.notEqual(
    result.abortedAt,
    null,
    'near-expiry validationDeferred must abort before lease expires',
  );
  assert.equal(result.finishes.length, 0);
  assert.equal(result.stops.length, 1);
  assert.ok(
    result.warnings.some(
      (line) =>
        line.includes('worker.heartbeat.validation_deferred') &&
        line.includes('"stops":true'),
    ),
  );
});
