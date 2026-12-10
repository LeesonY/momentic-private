import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenAIAdapter } from '@localqa/model-gateway';
import { StorageError } from '@localqa/storage';
import { BoundModel } from '../dist/index.js';

const profileId = 'a1a0a1a0-a1a0-41a0-81a0-a1a0a1a0a1a0';
const otherProfileId = 'b2b0b2b0-b2b0-42b0-82b0-b2b0b2b0b2b0';
const projectId = 'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1';
const taskId = 'a1a2a1a2-a1a2-41a2-81a2-a1a2a1a2a1a2';
const runId = 'a1a3a1a3-a1a3-41a3-81a3-a1a3a1a3a1a3';

const scope = { workerId: 'p32-worker', projectId };
const proof = {
  taskId,
  leaseToken: 'p32-lease-token',
  fencingToken: 7,
  contextVersion: 2,
};

function makeDocument(extra = {}) {
  return {
    configuredModelId: 'gpt-test',
    endpoint: 'https://example.test/v1',
    responseFormat: 'json_object',
    status: 'ready',
    ...extra,
  };
}

function makeProfile(extra = {}) {
  return {
    id: profileId,
    version: 4,
    name: 'p32-profile',
    endpoint: 'https://example.test/v1',
    configuredModelId: 'gpt-test',
    kind: 'openai_compatible',
    dataBoundary: 'internal',
    capabilities: {
      structuredOutput: true,
      nativeTools: true,
      imageInput: false,
    },
    responseFormat: 'json_object',
    status: 'ready',
    encryptedApiKey: 'cipher',
    approvedFallbackIds: [],
    ...extra,
  };
}

function makePayload() {
  return {
    purpose: 'decide',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '执行这一步。' }] },
    ],
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['done', 'toolCalls'],
      properties: {
        done: { type: 'boolean' },
        toolCalls: { type: 'array' },
      },
    },
    maxOutputTokens: 120,
  };
}

function makeAdapter(onCall) {
  return createOpenAIAdapter(async () => {
    onCall?.();
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: '{"done":true,"toolCalls":[]}' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 8 },
      }),
      { status: 200 },
    );
  });
}

function makeTrackedCoordinator({
  onValidateLease,
  onModelVersionQuery,
  onCircuitQuery,
} = {}) {
  let inTx = false;
  let txDepth = 0;
  let maxDepth = 0;
  let txCount = 0;
  let validateCount = 0;
  const events = [];

  const defaultJob = {
    role: 'executor',
    id: taskId,
    run_id: runId,
    case_id: null,
  };
  const defaultRun = {
    id: runId,
    effectiveConfig: { models: { executor: { profileId, version: 4 } } },
  };

  const coordinator = {
    async tx(fn) {
      txCount += 1;
      const id = txCount;
      txDepth += 1;
      if (txDepth > maxDepth) maxDepth = txDepth;
      inTx = true;
      events.push(`tx:${id}:start`);
      try {
        return await fn({
          query: async (sql, params) => {
            if (sql.includes('model_profile_versions')) {
              events.push(`tx:${id}:model_profile_versions`);
              if (onModelVersionQuery)
                return onModelVersionQuery(id, sql, params);
              return { rows: [{ document: makeDocument() }] };
            }
            if (sql.includes('model_profile_circuit_breakers')) {
              events.push(`tx:${id}:circuit`);
              if (onCircuitQuery) return onCircuitQuery(id, sql, params);
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes('FROM artifacts')) {
              events.push(`tx:${id}:artifacts`);
              return { rows: [] };
            }
            if (sql.includes('budget_reservations')) {
              return { rows: [{ status: 'settled' }] };
            }
            return { rowCount: 1, rows: [] };
          },
        });
      } finally {
        events.push(`tx:${id}:end`);
        txDepth -= 1;
        inTx = txDepth > 0;
      }
    },
    async validateLease() {
      validateCount += 1;
      assert.equal(inTx, true, 'validateLease must run inside a transaction');
      events.push(`validateLease:${validateCount}`);
      if (onValidateLease) return onValidateLease(validateCount);
      return { job: defaultJob, run: defaultRun };
    },
    async reserve() {
      return {
        requestId: 'p32-req-1',
        id: 'p32-res-1',
        amount: { modelCalls: 1, totalTokens: 64 },
      };
    },
    async settle() {},
  };

  return {
    coordinator,
    isInTx: () => inTx,
    getTxDepth: () => txDepth,
    getMaxDepth: () => maxDepth,
    getTxCount: () => txCount,
    getValidateCount: () => validateCount,
    events,
  };
}

test('BoundModel.loadFrozen executes options.profile strictly outside coordinator.tx (inTx === false) for call and complete', async () => {
  const tracked = makeTrackedCoordinator();
  let providerCalls = 0;
  let profileCalls = 0;
  let nestedProfileTxOverlap = false;

  const model = new BoundModel(tracked.coordinator, scope, {
    adapter: makeAdapter(() => {
      providerCalls += 1;
    }),
    profile: async (id, version) => {
      profileCalls += 1;
      // Hard assertion: options.profile MUST NOT execute inside coordinator.tx
      assert.equal(
        tracked.isInTx(),
        false,
        'options.profile must not run while holding coordinator.tx',
      );
      assert.equal(tracked.getTxDepth(), 0);
      assert.equal(id, profileId);
      assert.equal(version, 4);
      tracked.events.push('profile:start');
      // Simulate production modelRepo.readVersion opening its own DB transaction
      // + vault.decrypt without ever nesting inside coordinator.tx.
      await new Promise((resolve) => setImmediate(resolve));
      if (tracked.isInTx()) nestedProfileTxOverlap = true;
      tracked.events.push('profile:end');
      return makeProfile();
    },
    decryptKey: () => 'p32-test-key',
  });

  const record = await model.call(proof, 'executor', makePayload());
  assert.equal(record.requestResult, 'ok');
  assert.equal(providerCalls, 1);
  assert.equal(profileCalls, 1);
  assert.equal(nestedProfileTxOverlap, false);
  assert.equal(tracked.getMaxDepth(), 1);

  // Verify exact phase ordering:
  // tx:1 (validateLease) -> tx:1:end -> profile -> tx:2 (validateLease + version + artifacts + circuit) -> tx:2:end
  const tx1End = tracked.events.indexOf('tx:1:end');
  const profileStart = tracked.events.indexOf('profile:start');
  const profileEnd = tracked.events.indexOf('profile:end');
  const tx2Start = tracked.events.indexOf('tx:2:start');
  const tx2Version = tracked.events.indexOf('tx:2:model_profile_versions');
  assert.ok(
    tx1End >= 0 && tx1End < profileStart,
    `tx1 must end before profile: ${tracked.events}`,
  );
  assert.ok(
    profileEnd < tx2Start,
    `profile must end before tx2 starts: ${tracked.events}`,
  );
  assert.ok(
    tx2Start < tx2Version,
    `model_profile_versions must be rechecked in tx2: ${tracked.events}`,
  );

  // Also check BoundModel.complete path
  const trackedComplete = makeTrackedCoordinator();
  let completeProfileInTx = null;
  const completeModel = new BoundModel(trackedComplete.coordinator, scope, {
    adapter: makeAdapter(),
    profile: async () => {
      completeProfileInTx = trackedComplete.isInTx();
      return makeProfile();
    },
    decryptKey: () => 'p32-test-key',
  });
  const completeRecord = await completeModel.complete(proof, {
    ...makePayload(),
    taskId,
    profileId,
    contextVersion: proof.contextVersion,
  });
  assert.equal(completeRecord.requestResult, 'ok');
  assert.equal(completeProfileInTx, false);
});

test('BoundModel.loadFrozen short tx 2 intercepts concurrent lease expiration without calling provider or circuit breaker', async () => {
  let circuitChecks = 0;
  let providerCalls = 0;
  const tracked = makeTrackedCoordinator({
    onValidateLease: (count) => {
      if (count === 1) {
        return {
          job: { role: 'executor', id: taskId, run_id: runId, case_id: null },
          run: {
            id: runId,
            effectiveConfig: {
              models: { executor: { profileId, version: 4 } },
            },
          },
        };
      }
      throw new StorageError('LEASE_EXPIRED');
    },
    onCircuitQuery: () => {
      circuitChecks += 1;
      return { rows: [], rowCount: 0 };
    },
  });

  const model = new BoundModel(tracked.coordinator, scope, {
    adapter: makeAdapter(() => {
      providerCalls += 1;
    }),
    profile: async () => {
      assert.equal(tracked.isInTx(), false);
      return makeProfile();
    },
    decryptKey: () => 'p32-test-key',
  });

  await assert.rejects(
    () => model.call(proof, 'executor', makePayload()),
    (err) => err instanceof StorageError && err.code === 'LEASE_EXPIRED',
  );
  assert.equal(tracked.getValidateCount(), 2);
  assert.equal(circuitChecks, 0);
  assert.equal(providerCalls, 0);
});

test('BoundModel.loadFrozen short tx 2 intercepts concurrent binding version or profile drift', async () => {
  for (const driftedBinding of [
    { profileId, version: 5 },
    { profileId: otherProfileId, version: 4 },
  ]) {
    let providerCalls = 0;
    const tracked = makeTrackedCoordinator({
      onValidateLease: (count) => ({
        job: { role: 'executor', id: taskId, run_id: runId, case_id: null },
        run: {
          id: runId,
          effectiveConfig: {
            models: {
              executor:
                count === 1 ? { profileId, version: 4 } : driftedBinding,
            },
          },
        },
      }),
    });

    const model = new BoundModel(tracked.coordinator, scope, {
      adapter: makeAdapter(() => {
        providerCalls += 1;
      }),
      profile: async () => {
        assert.equal(tracked.isInTx(), false);
        return makeProfile();
      },
      decryptKey: () => 'p32-test-key',
    });

    await assert.rejects(
      () => model.call(proof, 'executor', makePayload()),
      (err) => err instanceof StorageError && err.code === 'VERSION_CONFLICT',
    );
    assert.equal(providerCalls, 0);
  }
});

test('BoundModel.loadFrozen short tx 2 intercepts concurrent grant revocation or status disabling', async () => {
  // Grant revoked concurrently between tx 1 and tx 2
  let providerCalls = 0;
  const revoked = makeTrackedCoordinator({
    onModelVersionQuery: () => ({ rows: [] }),
  });
  await assert.rejects(
    () =>
      new BoundModel(revoked.coordinator, scope, {
        adapter: makeAdapter(() => {
          providerCalls += 1;
        }),
        profile: async () => {
          assert.equal(revoked.isInTx(), false);
          return makeProfile();
        },
        decryptKey: () => 'p32-test-key',
      }).call(proof, 'executor', makePayload()),
    (err) => err instanceof StorageError && err.code === 'NOT_FOUND',
  );
  assert.equal(providerCalls, 0);

  // Profile disabled concurrently between tx 1 and tx 2
  const disabled = makeTrackedCoordinator({
    onModelVersionQuery: () => ({
      rows: [{ document: makeDocument({ status: 'disabled' }) }],
    }),
  });
  await assert.rejects(
    () =>
      new BoundModel(disabled.coordinator, scope, {
        adapter: makeAdapter(() => {
          providerCalls += 1;
        }),
        profile: async () => {
          assert.equal(disabled.isInTx(), false);
          return makeProfile();
        },
        decryptKey: () => 'p32-test-key',
      }).call(proof, 'executor', makePayload()),
    (err) => err instanceof StorageError && err.code === 'MODEL_NOT_CONFIGURED',
  );
  assert.equal(providerCalls, 0);
});

test('BoundModel.loadFrozen fails fast in tx 1 without calling options.profile on invalid request', async () => {
  let profileCalls = 0;
  const tracked = makeTrackedCoordinator();
  const model = new BoundModel(tracked.coordinator, scope, {
    adapter: makeAdapter(),
    profile: async () => {
      profileCalls += 1;
      return makeProfile();
    },
    decryptKey: () => 'p32-test-key',
  });

  // requestedProfileId mismatch in complete()
  await assert.rejects(
    () =>
      model.complete(proof, {
        ...makePayload(),
        taskId,
        profileId: otherProfileId,
        contextVersion: proof.contextVersion,
      }),
    (err) => err instanceof StorageError && err.code === 'MODEL_NOT_CONFIGURED',
  );
  assert.equal(profileCalls, 0);
  assert.equal(tracked.getTxCount(), 1);

  // criterionId passed for non-assert call()
  await assert.rejects(
    () => model.call(proof, 'executor', makePayload(), 'unexpected-criterion'),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );
  assert.equal(profileCalls, 0);
  assert.equal(tracked.getTxCount(), 2);

  // options.profile returns wrong version -> rejected before tx 2 opens
  const mismatch = makeTrackedCoordinator();
  const mismatchModel = new BoundModel(mismatch.coordinator, scope, {
    adapter: makeAdapter(),
    profile: async () => {
      assert.equal(mismatch.isInTx(), false);
      return makeProfile({ version: 99 });
    },
    decryptKey: () => 'p32-test-key',
  });
  await assert.rejects(
    () => mismatchModel.call(proof, 'executor', makePayload()),
    (err) => err instanceof StorageError && err.code === 'VERSION_CONFLICT',
  );
  assert.equal(mismatch.getTxCount(), 1);
});
