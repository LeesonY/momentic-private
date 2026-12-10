import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DatabaseUnavailableError, StorageError } from '@localqa/storage';
import { Coordinator, PREFETCH_RETRY, RuntimeClient } from '../dist/index.js';

const scope = { projectId: randomUUID(), workerId: 'p30-heartbeat-unit' };
const proof = {
  taskId: randomUUID(),
  fencingToken: 9,
  leaseToken: 'unit-lease-token',
  contextVersion: 3,
};

function makeRuntime(coordinator) {
  return new RuntimeClient(
    {
      ...coordinator,
      authExecution: coordinator.authExecution ?? {
        async renewForHeartbeat() {},
      },
    },
    scope,
    {},
    {},
  );
}

test('RuntimeClient.heartbeat preserves Phase 1 leaseUntil and sets validationDeferred=true when Phase 2 hits transient DB lock timeout', async () => {
  const renewedUntil = new Date(Date.now() + 45_000).toISOString();
  let phase2Calls = 0;
  const order = [];
  const runtime = makeRuntime({
    authExecution: {
      async renewForHeartbeat(receivedScope, receivedProof) {
        order.push('auth-renew');
        assert.deepEqual(receivedScope, scope);
        assert.equal(receivedProof, proof);
      },
    },
    leases: {
      async heartbeat() {
        return {
          leaseUntil: renewedUntil,
          cancelRequested: false,
          contextVersion: proof.contextVersion,
        };
      },
    },
    async tx() {
      order.push('phase2');
      phase2Calls += 1;
      throw new DatabaseUnavailableError('lock_timeout 55P03');
    },
  });

  const result = await runtime.heartbeat(proof, 45);
  assert.equal(phase2Calls, 1);
  assert.deepEqual(order, ['auth-renew', 'phase2']);
  assert.deepEqual(result, {
    leaseUntil: renewedUntil,
    cancelRequested: false,
    contextVersion: proof.contextVersion,
    validationDeferred: true,
  });
});

test('Phase 2 prefetch races are deferred after a successful Phase 1/auth renewal', async () => {
  const renewedUntil = new Date(Date.now() + 45_000).toISOString();
  const runtime = makeRuntime({
    authExecution: {
      async renewForHeartbeat() {},
    },
    leases: {
      async heartbeat() {
        return {
          leaseUntil: renewedUntil,
          cancelRequested: false,
          contextVersion: proof.contextVersion,
        };
      },
    },
    async tx() {
      throw PREFETCH_RETRY;
    },
  });

  assert.deepEqual(await runtime.heartbeat(proof, 45), {
    leaseUntil: renewedUntil,
    cancelRequested: false,
    contextVersion: proof.contextVersion,
    validationDeferred: true,
  });
});

test('Phase 1 context-version change cancels immediately without renewing auth or entering Phase 2', async () => {
  let phase2Calls = 0;
  const runtime = makeRuntime({
    leases: {
      async heartbeat() {
        return {
          leaseUntil: new Date(Date.now() + 45_000).toISOString(),
          cancelRequested: false,
          contextVersion: proof.contextVersion + 1,
        };
      },
    },
    authExecution: {
      async renewForHeartbeat() {
        assert.fail('must not renew auth from a stale context fence');
      },
    },
    async tx() {
      phase2Calls += 1;
      return {};
    },
  });
  const result = await runtime.heartbeat(proof, 45);
  assert.equal(result.contextVersion, proof.contextVersion + 1);
  assert.equal(result.cancelRequested, true);
  assert.equal(result.validationDeferred, undefined);
  assert.equal(phase2Calls, 0);
});

test('auth renewal transient failure defers validation without entering Phase 2', async () => {
  const renewedUntil = new Date(Date.now() + 45_000).toISOString();
  const runtime = makeRuntime({
    leases: {
      async heartbeat() {
        return {
          leaseUntil: renewedUntil,
          cancelRequested: false,
          contextVersion: proof.contextVersion,
        };
      },
    },
    authExecution: {
      async renewForHeartbeat(receivedScope, receivedProof) {
        assert.deepEqual(receivedScope, scope);
        assert.equal(receivedProof, proof);
        throw new DatabaseUnavailableError(
          'Connection terminated due to connection timeout',
        );
      },
    },
    async tx() {
      assert.fail('Phase 2 must be deferred if auth renewal DB is transient');
    },
  });
  const result = await runtime.heartbeat(proof, 45);
  assert.equal(result.validationDeferred, true);
  assert.equal(result.leaseUntil, renewedUntil);
});

test('auth renewal lease loss is still non-transient and propagates', async () => {
  const expired = new StorageError('LEASE_EXPIRED');
  const runtime = makeRuntime({
    leases: {
      async heartbeat() {
        return {
          leaseUntil: new Date(Date.now() + 45_000).toISOString(),
          cancelRequested: false,
          contextVersion: proof.contextVersion,
        };
      },
    },
    authExecution: {
      async renewForHeartbeat() {
        throw expired;
      },
    },
    async tx() {
      assert.fail('Phase 2 must not run after real auth lease loss');
    },
  });
  await assert.rejects(
    runtime.heartbeat(proof, 45),
    (error) => error === expired,
  );
});

test('RuntimeClient.heartbeat preserves cancellation from Phase 1 without entering auth renewal or Phase 2', async () => {
  let phase2Calls = 0;
  const existingUntil = new Date(Date.now() + 30_000).toISOString();
  const runtime = makeRuntime({
    leases: {
      async heartbeat() {
        return {
          leaseUntil: existingUntil,
          cancelRequested: true,
          contextVersion: proof.contextVersion + 1,
        };
      },
    },
    authExecution: {
      async renewForHeartbeat() {
        assert.fail('Phase 1 cancellation must not renew private auth');
      },
    },
    async tx() {
      phase2Calls += 1;
      throw new DatabaseUnavailableError('lock_timeout 55P03');
    },
  });

  const result = await runtime.heartbeat(proof, 45);
  assert.equal(result.validationDeferred, undefined);
  assert.equal(result.cancelRequested, true);
  assert.equal(result.contextVersion, proof.contextVersion + 1);
  assert.equal(result.leaseUntil, existingUntil);
  assert.equal(phase2Calls, 0);
});

test('RuntimeClient.heartbeat propagates non-transient Phase 2 errors (LEASE_EXPIRED, SCOPE_CHANGED, BUDGET_EXCEEDED) immediately', async () => {
  const renewedUntil = new Date(Date.now() + 45_000).toISOString();
  for (const code of ['LEASE_EXPIRED', 'SCOPE_CHANGED', 'BUDGET_EXCEEDED']) {
    const runtime = makeRuntime({
      leases: {
        async heartbeat() {
          return {
            leaseUntil: renewedUntil,
            cancelRequested: false,
            contextVersion: proof.contextVersion,
          };
        },
      },
      async tx() {
        throw new StorageError(code);
      },
    });
    await assert.rejects(
      runtime.heartbeat(proof, 45),
      (error) => error instanceof StorageError && error.code === code,
      `Phase 2 ${code} must propagate immediately`,
    );
  }
});

test('RuntimeClient.heartbeat propagates Phase 1 lease loss and transient Phase 1 failure without calling Phase 2', async () => {
  for (const phase1Error of [
    new StorageError('LEASE_EXPIRED'),
    new DatabaseUnavailableError('phase1 lock_timeout'),
  ]) {
    let phase2Called = false;
    const runtime = makeRuntime({
      leases: {
        async heartbeat() {
          throw phase1Error;
        },
      },
      async tx() {
        phase2Called = true;
      },
    });
    await assert.rejects(
      runtime.heartbeat(proof, 45),
      (error) => error === phase1Error,
    );
    assert.equal(phase2Called, false);
  }
});

test('Coordinator.checkTimeBudget prefers run_budgets.active_sample via COALESCE with fallback to audit_log', async () => {
  const runId = randomUUID();
  const projectId = randomUUID();
  const seenSql = [];
  const coordinator = new Coordinator({
    db: {},
    vault: {},
    serviceActor: { userId: randomUUID() },
  });
  coordinator.sessions = {
    read: async () => ({ version: 1 }),
  };
  coordinator.change = async (_client, run, status, phase, reason) => ({
    ...run,
    status,
    phase,
    terminationReason: reason,
  });

  const run = {
    id: runId,
    projectId,
    status: 'running',
    phase: 'execute',
    terminationReason: null,
    executionMode: 'smoke',
    effectiveConfig: {
      budget: { maxActiveSeconds: 60 },
      reproduction: { enabled: true },
    },
    budgetUsed: { activeSeconds: 62 },
  };
  const client = {
    async query(sql) {
      seenSql.push(sql);
      if (sql.includes('COALESCE(')) {
        return {
          rows: [
            {
              now: new Date('2026-12-10T00:01:02.000Z'),
              sample: {
                sampleAt: Date.parse('2026-12-10T00:01:02.000Z'),
                carry: 0.25,
              },
            },
          ],
        };
      }
      if (sql.includes("role='reproducer'")) return { rows: [] };
      if (sql.includes("'reproduction.grace'")) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const updated = await coordinator.checkTimeBudget(client, run);
  assert.equal(updated.terminationReason, 'budget_limit');
  const sampleSql = seenSql.find((sql) => sql.includes('AS sample'));
  assert.ok(sampleSql, 'checkTimeBudget should query active sample');
  assert.match(sampleSql, /SELECT active_sample FROM run_budgets/);
  assert.match(sampleSql, /COALESCE\(/);
});
