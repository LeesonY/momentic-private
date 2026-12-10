import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  LeaseRepository,
  isTransientDatabaseError,
  mapDatabaseError,
  pulseActiveTime,
} from '../dist/index.js';

const migrationsDir = new URL('../migrations/', import.meta.url);
const migrationSql = readFileSync(
  new URL('059_audit_log_indexes_and_active_sample.sql', migrationsDir),
  'utf8',
);

const rows = (values = []) => ({ rows: values, rowCount: values.length });

test('058 breaker clear, 059 active-sample indexes, and 060 RLS fix remain ordered without rewriting history', () => {
  const files = readdirSync(migrationsDir).filter((name) =>
    name.endsWith('.sql'),
  );
  assert.ok(
    files.includes('058_auth_profile_login_breaker_clear.sql'),
    'migration 058 contains the breaker-clear support',
  );
  assert.ok(
    files.includes('059_audit_log_indexes_and_active_sample.sql'),
    'migration 059 must exist',
  );
  assert.ok(
    files.includes('060_auth_profile_login_breaker_function.sql'),
    'migration 060 contains the RLS-safe admin clear function',
  );
  assert.ok(
    files.indexOf('058_auth_profile_login_breaker_clear.sql') <
      files.indexOf('059_audit_log_indexes_and_active_sample.sql') &&
      files.indexOf('059_audit_log_indexes_and_active_sample.sql') <
        files.indexOf('060_auth_profile_login_breaker_function.sql'),
    'migration numbering preserves breaker-clear, agy indexes, then the RLS fix',
  );
  assert.match(
    migrationSql,
    /CREATE INDEX IF NOT EXISTS audit_log_project_object_action_created\s+ON audit_log \(project_id, object_id, action, created_at DESC, id DESC\)/,
  );
  assert.match(
    migrationSql,
    /CREATE INDEX IF NOT EXISTS action_intents_unknown_outcome\s+ON action_intents \(project_id, run_id, task_id, id\)\s+WHERE outcome = 'unknown'/,
  );
  assert.match(
    migrationSql,
    /CREATE INDEX IF NOT EXISTS steps_running_by_run\s+ON steps \(project_id, run_id, task_id, action_id\)\s+WHERE document->>'status' = 'running'/,
  );
  assert.match(
    migrationSql,
    /ALTER TABLE run_budgets\s+ADD COLUMN IF NOT EXISTS active_sample jsonb/,
  );
  const executableSql = migrationSql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
  assert.doesNotMatch(
    executableSql,
    /CREATE\s+INDEX\s+CONCURRENTLY/i,
    'migrate() wraps each SQL file in BEGIN ... COMMIT, so CONCURRENTLY is invalid',
  );
  assert.doesNotMatch(
    executableSql,
    /\bDELETE\s+FROM\b|\bTRUNCATE\b|\bDROP\s+TABLE\b/i,
    'migration 059 must not delete historical audit_log rows',
  );
});

test('pulseActiveTime falls back once to legacy audit_log active.sample when run_budgets.active_sample is NULL and never inserts active.sample into audit_log again', async () => {
  const projectId = randomUUID();
  const runId = randomUUID();
  let now = Date.parse('2026-12-10T00:00:10.000Z');
  let activeSample = null;
  let activeSeconds = 12;
  let hasRunningJob = true;
  const legacyAuditSample = {
    sampleAt: now - 3400,
    active: true,
    carry: 0.7,
  };
  let auditSelects = 0;
  let auditInserts = 0;

  const client = {
    async query(sql, params = []) {
      if (sql.includes('SELECT rb.active_sample')) {
        assert.deepEqual(params, [projectId, runId]);
        return rows([
          {
            active_sample: activeSample ? { ...activeSample } : null,
            milliseconds: now,
            active: hasRunningJob,
          },
        ]);
      }
      if (
        sql.includes(
          "FROM audit_log WHERE project_id=$1 AND object_id=$2 AND action='active.sample'",
        )
      ) {
        auditSelects += 1;
        return rows([{ redacted_summary: legacyAuditSample }]);
      }
      if (sql.startsWith('INSERT INTO audit_log')) {
        auditInserts += 1;
        throw new Error(
          'pulseActiveTime must never insert active.sample into audit_log',
        );
      }
      if (
        sql.startsWith(
          "UPDATE run_budgets SET used=jsonb_set(used,'{activeSeconds}'",
        )
      ) {
        assert.deepEqual(params.slice(0, 2), [projectId, runId]);
        activeSeconds += params[2];
        activeSample = { ...params[3] };
        return rows();
      }
      if (
        sql ===
        'UPDATE run_budgets SET active_sample=$3 WHERE project_id=$1 AND run_id=$2'
      ) {
        assert.deepEqual(params.slice(0, 2), [projectId, runId]);
        activeSample = { ...params[2] };
        return rows();
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  // First pulse on an upgraded in-flight run: reads legacy audit_log sample
  // (3.4s + 0.7s carry = 4.1s -> +4s activeSeconds, 0.1s carry) and migrates
  // the single-row state onto run_budgets.active_sample.
  await pulseActiveTime(client, projectId, runId);
  assert.equal(auditSelects, 1);
  assert.equal(auditInserts, 0);
  assert.equal(activeSeconds, 16);
  assert.ok(activeSample);
  assert.equal(activeSample.sampleAt, now);
  assert.equal(activeSample.active, true);
  assert.ok(Math.abs(activeSample.carry - 0.1) < 1e-6);

  // Sub-second pulse updates run_budgets.active_sample without touching audit_log
  // or incrementing activeSeconds.
  now += 500;
  await pulseActiveTime(client, projectId, runId);
  assert.equal(auditSelects, 1, 'steady-state pulse must not query audit_log');
  assert.equal(auditInserts, 0);
  assert.equal(activeSeconds, 16);
  assert.ok(Math.abs(activeSample.carry - 0.6) < 1e-6);

  // Next pulse crosses whole second boundary (+1s) and transitions active -> false.
  now += 600;
  hasRunningJob = false;
  await pulseActiveTime(client, projectId, runId);
  assert.equal(auditSelects, 1);
  assert.equal(auditInserts, 0);
  assert.equal(activeSeconds, 17);
  assert.equal(activeSample.active, false);
  assert.ok(Math.abs(activeSample.carry - 0.2) < 1e-6);
});

test('Phase 1 LeaseRepository.heartbeat locks only jobs/task_leases and reads runs without FOR UPDATE', async () => {
  const projectId = randomUUID();
  const runId = randomUUID();
  const taskId = randomUUID();
  const calls = [];
  const nextLeaseUntil = new Date(Date.now() + 45_000);
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.startsWith("SET LOCAL lock_timeout = '3s'")) return rows();
      if (sql.includes('AS lease_active FROM jobs j JOIN runs r')) {
        return rows([
          {
            id: taskId,
            project_id: projectId,
            run_id: runId,
            worker_id: 'p30-worker',
            lease_until: new Date(Date.now() + 20_000),
            fencing_token: '4',
            status: 'running',
            role: 'executor',
            document: { role: 'executor', summary: 'execute' },
            context_version: 2,
            run_status: 'running',
            run_termination_reason: null,
            lease_active: true,
          },
        ]);
      }
      if (
        sql.startsWith(
          'SELECT context_version,status,termination_reason FROM runs',
        )
      ) {
        return rows([
          {
            context_version: 2,
            status: 'running',
            termination_reason: null,
          },
        ]);
      }
      if (sql.startsWith('UPDATE jobs SET lease_until='))
        return rows([{ lease_until: nextLeaseUntil }]);
      if (sql.startsWith('UPDATE task_leases SET lease_until=')) return rows();
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const repo = new LeaseRepository({ worker: (_scope, work) => work(client) });
  const result = await repo.heartbeat(
    { projectId, workerId: 'p30-worker' },
    { taskId, fencingToken: 4, leaseToken: 'lease-tok', contextVersion: 2 },
    45,
  );
  assert.equal(result.cancelRequested, false);
  assert.equal(result.leaseUntil, nextLeaseUntil.toISOString());
  const runQuery = calls.find((sql) =>
    sql.startsWith(
      'SELECT context_version,status,termination_reason FROM runs',
    ),
  );
  assert.ok(runQuery, 'Phase 1 must read run metadata');
  assert.doesNotMatch(
    runQuery,
    /FOR UPDATE/i,
    'Phase 1 heartbeat must not block on runs FOR UPDATE',
  );
});

test('mapDatabaseError prioritizes PG/network error codes and recognizes pg-pool connection-timeout messages', () => {
  for (const code of [
    '55P03',
    '40P01',
    '40001',
    '53300',
    '57014',
    '08001',
    '08002',
    '08005',
    '08006',
    '08009',
    'ECONNRESET',
    'ECONNABORTED',
    'EAI_AGAIN',
    'ENETRESET',
    'EADDRNOTAVAIL',
    'ERR_SOCKET_CLOSED',
    'ERR_STREAM_PREMATURE_CLOSE',
  ]) {
    assert.throws(
      () => mapDatabaseError({ code }),
      (error) => isTransientDatabaseError(error),
      `expected database/syscall code ${code} to be transient`,
    );
  }
  for (const message of [
    'timeout exceeded when trying to connect',
    'Connection terminated due to connection timeout',
    'Connection terminated unexpectedly',
    'Client has encountered a connection error and is not queryable',
  ]) {
    assert.throws(
      () => mapDatabaseError({ message }),
      (error) => isTransientDatabaseError(error),
      `expected connection message ${message} to be transient`,
    );
  }
  assert.throws(
    () =>
      mapDatabaseError({
        code: '23505',
        message: 'Connection terminated unexpectedly',
      }),
    (error) =>
      error.code === 'IDEMPOTENCY_CONFLICT' && !isTransientDatabaseError(error),
    'specific SQL constraint codes take precedence over broad message text',
  );
  assert.throws(
    () => mapDatabaseError({ code: 'ETIMEDOUT', message: 'LEASE_EXPIRED' }),
    (error) => isTransientDatabaseError(error),
    'a stable transient driver code must take precedence over message text',
  );
  for (const nonTransient of [
    { message: 'LEASE_EXPIRED' },
    { code: '23514' },
    { code: '42501' },
  ]) {
    assert.throws(
      () => mapDatabaseError(nonTransient),
      (error) => !isTransientDatabaseError(error),
      `expected ${JSON.stringify(nonTransient)} to be non-transient`,
    );
  }
});
