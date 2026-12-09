import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DatabaseUnavailableError, StorageError } from '@localqa/storage';
import { Coordinator, RuntimeClient } from '../dist/index.js';

const scope = { projectId: randomUUID(), workerId: 'p30-heartbeat-unit' };
const proof = {
  taskId: randomUUID(),
  fencingToken: 9,
  leaseToken: 'unit-lease-token',
  contextVersion: 3,
};

function makeRuntime(coordinator) {
  return new RuntimeClient(coordinator, scope, {}, {});
}

test('RuntimeClient.heartbeat preserves Phase 1 leaseUntil and sets validationDeferred=true when Phase 2 hits transient DB lock timeout', async () => {
  const renewedUntil = new Date(Date.now() + 45_000).toISOString();
  let phase2Calls = 0;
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
      phase2Calls += 1;
      throw new DatabaseUnavailableError('lock_timeout 55P03');
    },
  });

  const result = await runtime.heartbeat(proof, 45);
  assert.equal(phase2Calls, 1);
  assert.deepEqual(result, {
    leaseUntil: renewedUntil,
    cancelRequested: false,
    contextVersion: proof.contextVersion,
    validationDeferred: true,
  });
});

test('RuntimeClient.heartbeat keeps cancelRequested and contextVersion changes from Phase 1 even when Phase 2 is deferred', async () => {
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
    async tx() {
      throw new DatabaseUnavailableError('lock_timeout 55P03');
    },
  });

  const result = await runtime.heartbeat(proof, 45);
  assert.equal(result.validationDeferred, true);
  assert.equal(result.cancelRequested, true);
  assert.equal(result.contextVersion, proof.contextVersion + 1);
  assert.equal(result.leaseUntil, existingUntil);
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
