import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Coordinator, RuntimeClient, ArtifactStore } from '../dist/index.js';
import { criteriaHash as storageHash } from '@localqa/storage';
import { smokeCase, criteriaHash } from '@localqa/domain';
test('RuntimeClient has no enumerable/reflection-readable DB, actor, KEK, scope or adapter state', () => {
  const runtime = new RuntimeClient(
    {},
    Object.freeze({ projectId: randomUUID(), workerId: 'test-only' }),
    new ArtifactStore('packages/orchestrator/.artifacts'),
    {},
  );
  assert.deepEqual(Object.keys(runtime), []);
  assert.equal(runtime.coordinator, undefined);
  assert.equal(runtime.scope, undefined);
  assert.equal(JSON.stringify(runtime), '{}');
});
test('continuation budget uses current charges and all outstanding reservations', async () => {
  const scope = { projectId: randomUUID(), workerId: 'test-only' };
  const proof = { taskId: randomUUID() };
  const run = { id: randomUUID() };
  let budget;
  const coordinator = Object.create(Coordinator.prototype);
  coordinator.tx = (fn) =>
    fn({
      async query(sql, args) {
        assert.match(sql, /FROM run_budgets/);
        assert.deepEqual(args, [scope.projectId, run.id]);
        return { rows: budget ? [budget] : [] };
      },
    });
  coordinator.validateLease = async (_client, boundScope, lease) => {
    assert.deepEqual(boundScope, scope);
    assert.equal(lease, proof);
    return { run };
  };
  const runtime = new RuntimeClient(coordinator, scope, {}, {});
  assert.equal(await runtime.availableRunActions(proof), 0);
  budget = { limits: { maxActions: 100 }, used: { actions: 91 }, reserved: {} };
  assert.equal(await runtime.availableRunActions(proof), 9);
  budget.reserved.actions = 7;
  assert.equal(await runtime.availableRunActions(proof), 2);
  budget.used.actions = 94;
  assert.equal(await runtime.availableRunActions(proof), 0);
});

test('criteria hash matches accepted storage canonical algorithm', () => {
  const c = smokeCase(
    { id: randomUUID(), projectId: randomUUID() },
    'http://localhost:8080/',
  );
  assert.equal(criteriaHash(c), storageHash(c));
});
test('invalid platform/project slot policy is rejected', () => {
  for (const n of [0, -1, 1.5, NaN])
    assert.throws(
      () =>
        new Coordinator({
          db: {},
          serviceActor: { userId: randomUUID() },
          vault: {},
          platformSlots: n,
        }),
    );
});
