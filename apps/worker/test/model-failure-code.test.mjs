import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureOutcome, modelFailureCode } from '../dist/index.js';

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
