import assert from 'node:assert/strict';
import test from 'node:test';
import { retestOutcome } from '../dist/routes/retests.js';

test('a run that ended leaves no retest in progress', () => {
  // A retest cancelled or failed before a verdict is no longer "复测中".
  assert.equal(retestOutcome('pending', 'cancelled', true), 'inconclusive');
  assert.equal(retestOutcome('pending', 'failed', false), 'not_run');
  assert.equal(retestOutcome(undefined, 'completed', false), 'not_run');
  assert.equal(retestOutcome(undefined, 'cancelled', true), 'inconclusive');
  // A decided outcome stands; a running retest is still in progress.
  assert.equal(retestOutcome('recurred', 'cancelled', true), 'recurred');
  assert.equal(retestOutcome('fixed', 'completed', true), 'fixed');
  assert.equal(retestOutcome('pending', 'running', true), 'pending');
  assert.equal(retestOutcome(undefined, 'queued', false), 'pending');
});
