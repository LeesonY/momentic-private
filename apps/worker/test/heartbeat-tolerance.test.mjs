import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseUnavailableError, StorageError } from '@localqa/storage';
import { heartbeatFailureStops } from '../dist/index.js';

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
