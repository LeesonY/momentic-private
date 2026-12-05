import assert from 'node:assert/strict';
import test from 'node:test';
import { retestModelProfileId, retestOutcome } from '../dist/routes/retests.js';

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

test("a retest uses the named model, else the reporting run's model", () => {
  const original = '11111111-1111-4111-8111-111111111111';
  const named = '22222222-2222-4222-8222-222222222222';
  assert.equal(retestModelProfileId(undefined, original), original);
  assert.equal(retestModelProfileId({}, original), original);
  assert.equal(
    retestModelProfileId({ modelProfileId: named }, original),
    named,
  );
  assert.equal(
    retestModelProfileId({ modelProfileId: named }, undefined),
    named,
  );
  assert.equal(retestModelProfileId(undefined, undefined), undefined);
  for (const invalidBody of [null, 42, 'wrong-root', []])
    assert.throws(() => retestModelProfileId(invalidBody, original), {
      code: 'VALIDATION_ERROR',
    });
  for (const bad of [null, 'not-a-uuid', 42, ''])
    assert.throws(
      () => retestModelProfileId({ modelProfileId: bad }, original),
      { code: 'VALIDATION_ERROR' },
    );
});
