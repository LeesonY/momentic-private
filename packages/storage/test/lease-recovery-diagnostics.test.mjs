import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { LeaseRepository } from '../dist/leases.js';

const row = (rows = []) => ({ rows, rowCount: rows.length });

test('heartbeat scopes a bounded lock_timeout before taking the fenced job/run locks', async () => {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const workerId = 'heartbeat-test-worker';
  const leaseUntil = new Date(Date.now() + 45_000);
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SET LOCAL lock_timeout = '3s'")) return row();
      if (sql.startsWith('SELECT j.*,r.context_version'))
        return row([
          {
            id: taskId,
            project_id: projectId,
            run_id: randomUUID(),
            worker_id: workerId,
            lease_until: leaseUntil,
            fencing_token: '3',
            status: 'running',
            role: 'executor',
            document: { role: 'executor', summary: 'execute' },
            context_version: 1,
            run_status: 'running',
            run_termination_reason: null,
            lease_active: true,
          },
        ]);
      if (
        sql.startsWith(
          'SELECT context_version,status,termination_reason FROM runs',
        )
      )
        return row([
          {
            context_version: 1,
            status: 'running',
            termination_reason: null,
          },
        ]);
      if (sql.startsWith('UPDATE jobs SET lease_until='))
        return row([{ lease_until: new Date(Date.now() + 45_000) }]);
      if (sql.startsWith('UPDATE task_leases SET lease_until=')) return row();
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const repository = new LeaseRepository({
    worker: (_scope, work) => work(client),
  });
  const result = await repository.heartbeat(
    { projectId, workerId },
    {
      taskId,
      fencingToken: 3,
      leaseToken: 'test-token',
      contextVersion: 1,
    },
  );

  assert.equal(result.cancelRequested, false);
  assert.match(calls[0].sql, /SET LOCAL lock_timeout = '3s'/);
  assert.match(calls[1].sql, /FOR UPDATE OF j,l/);
});

test('expired-lease recovery log includes the lease expiry and explicitly marks unavailable heartbeat history', async () => {
  const projectId = randomUUID();
  const runId = randomUUID();
  const taskId = randomUUID();
  const leaseUntil = new Date('2026-12-04T07:51:00.000Z');
  const job = {
    id: taskId,
    project_id: projectId,
    run_id: runId,
    worker_id: 'worker-diagnostic-test',
    lease_until: leaseUntil,
    fencing_token: '2',
    status: 'running',
    role: 'executor',
    document: {
      id: taskId,
      runId,
      role: 'executor',
      summary: 'execute',
      status: 'running',
      attempt: 1,
      elapsedSeconds: 0,
    },
    result: { stage: 'execute' },
  };
  const client = {
    async query(sql) {
      if (
        sql.includes("j.status='running' AND j.lease_until<=clock_timestamp()")
      )
        return row([job]);
      if (sql.startsWith('SELECT status,termination_reason FROM runs'))
        return row([{ status: 'running', termination_reason: null }]);
      if (sql.startsWith('SELECT 1 FROM action_intents')) return row();
      if (sql.startsWith('SELECT id,run_id,reserved FROM budget_reservations'))
        return row();
      if (
        sql.startsWith('UPDATE jobs SET status=') ||
        sql.startsWith('UPDATE action_intents') ||
        sql.startsWith('UPDATE case_attempts') ||
        sql.startsWith('UPDATE task_leases') ||
        sql.startsWith('INSERT INTO audit_log')
      )
        return row();
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const leases = new LeaseRepository({
    worker: (_scope, work) => work(client),
  });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(JSON.parse(line));
  try {
    assert.deepEqual(
      await leases.recoverExpired({ projectId, workerId: job.worker_id }),
      {
        requeued: 1,
        interrupted: 0,
      },
    );
  } finally {
    console.warn = originalWarn;
  }

  assert.deepEqual(warnings, [
    {
      event: 'worker.lease.expired',
      taskId,
      lease_until: leaseUntil.toISOString(),
      last_successful_heartbeat_at: null,
      recovery: 'requeued',
    },
  ]);
});
