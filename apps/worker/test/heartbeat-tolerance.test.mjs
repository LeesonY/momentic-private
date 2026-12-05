import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseUnavailableError, StorageError } from '@localqa/storage';
import {
  heartbeatFailureStops,
  heartbeatLateDiagnostic,
  heartbeatSlowDiagnostic,
  HEARTBEAT_SLOW_THRESHOLD_MS,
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
