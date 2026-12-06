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
