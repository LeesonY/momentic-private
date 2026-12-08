import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  failureOutcome,
  modelFailureCode,
  taskStopReason,
} from '../dist/index.js';

test('a request that does not fit the model is not the run budget', () => {
  // BUDGET_EXCEEDED on a returned record is one oversized request; reading it
  // as the run budget ended whole sessions as "额度用完" after 11 model calls.
  assert.equal(
    modelFailureCode({ errorCode: 'BUDGET_EXCEEDED' }),
    'MODEL_CONTEXT_EXCEEDED',
  );
  assert.equal(
    failureOutcome({ requestResult: 'budget_exceeded' }),
    'context_exceeded',
  );
  assert.equal(
    modelFailureCode({ errorCode: 'VALIDATION_ERROR' }),
    'MODEL_FAILURE',
  );
  assert.equal(modelFailureCode({ errorCode: 'RATE_LIMITED' }), 'RATE_LIMITED');
  assert.equal(modelFailureCode({ errorCode: null }), 'MODEL_FAILURE');
  assert.equal(
    failureOutcome({ requestResult: 'malformed', providerStatus: 400 }),
    'provider_rejected',
  );
  assert.equal(
    failureOutcome({ requestResult: 'malformed', providerStatus: 502 }),
    'malformed',
  );
  assert.equal(failureOutcome({ requestResult: 'malformed' }), 'malformed');
});

test('a caller cancellation stops a task exactly like CANCELLED, never as a model failure', () => {
  for (const role of ['executor', 'explorer', 'coordinator', 'reproducer']) {
    assert.deepEqual(taskStopReason('USER_CANCELLED', role), {
      code: 'CANCELLED',
      reason: 'worker_failure',
    });
    assert.deepEqual(
      taskStopReason('USER_CANCELLED', role),
      taskStopReason('CANCELLED', role),
    );
  }
  assert.deepEqual(taskStopReason('SERVICE_UNAVAILABLE', 'executor'), {
    code: 'SERVICE_UNAVAILABLE',
    reason: 'model_failure',
  });
  assert.equal(
    taskStopReason('BUDGET_EXCEEDED', 'executor').reason,
    'budget_limit',
  );
  assert.equal(
    taskStopReason('LEASE_EXPIRED', 'executor').reason,
    'worker_failure',
  );
  assert.equal(
    taskStopReason('POLICY_DENIED', 'executor').reason,
    'setup_failure',
  );
});
