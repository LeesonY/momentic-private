import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import {
  RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  RUN_WAITING_REASONS,
} from '@localqa/contracts';
import {
  buildRunWaitingDto,
  decorateRunsWithWaiting,
  isRunWaitingCandidate,
  readRunWaitingMap,
} from '../dist/index.js';

const migrationsDir = new URL('../migrations/', import.meta.url);
const migrationSql = readFileSync(
  new URL('051_run_waiting.sql', migrationsDir),
  'utf8',
);
const breakerMigrationSql = readFileSync(
  new URL('052_auth_profile_login_breakers.sql', migrationsDir),
  'utf8',
);
const signInBusyMigrationSql = readFileSync(
  new URL('055_run_waiting_sign_in_busy.sql', migrationsDir),
  'utf8',
);
const signInSourceMigrationSql = readFileSync(
  new URL('063_run_waiting_sign_in_sources.sql', migrationsDir),
  'utf8',
);

test('051_run_waiting.sql defines partial slot index, SECURITY DEFINER batch function, and b3d709a ownership joins', () => {
  assert.ok(readdirSync(migrationsDir).includes('051_run_waiting.sql'));
  assert.match(
    migrationSql,
    /CREATE INDEX budget_reservations_active_concurrency\s+ON budget_reservations\(project_id, run_id, task_id\)\s+WHERE kind = 'concurrency' AND status = 'reserved'/,
  );
  assert.match(
    migrationSql,
    /CREATE FUNCTION run_waiting\([\s\S]*?LANGUAGE sql STABLE SECURITY DEFINER\s+SET search_path TO pg_catalog, public\s+SET plan_cache_mode TO force_custom_plan/,
  );
  // The per-run projection and the slot counts are evaluated once, never per visible run.
  assert.match(migrationSql, /slot_counts AS MATERIALIZED \(/);
  assert.match(migrationSql, /active_eval AS MATERIALIZED \(/);
  assert.match(migrationSql, /decided AS MATERIALIZED \(/);
  // Claim never consults auth_profile_run_locks, so neither does a waiting reason.
  assert.doesNotMatch(migrationSql, /FROM public\.auth_profile_run_locks/);
  assert.doesNotMatch(migrationSql, /'auth_lock'|'run_concurrency'/);
  assert.match(
    migrationSql,
    /SELECT public\.can_project\(pid, 'viewer'\) AS allowed/,
  );
  assert.match(
    migrationSql,
    /REVOKE ALL ON FUNCTION run_waiting\(uuid, uuid\[\], integer, integer, integer\) FROM PUBLIC/,
  );
  assert.match(
    migrationSql,
    /GRANT EXECUTE ON FUNCTION run_waiting\(uuid, uuid\[\], integer, integer, integer\) TO localqa_app/,
  );
  // Ownership-scoped composite joins (b3d709a)
  assert.match(
    migrationSql,
    /JOIN public\.jobs j\s+ON j\.project_id = b\.project_id\s+AND j\.run_id = b\.run_id\s+AND j\.id = b\.task_id/,
  );
  assert.match(
    migrationSql,
    /WHERE j\.project_id = v\.project_id\s+AND j\.run_id = v\.id/,
  );
  // Never touches platform_secrets or secret_versions
  assert.doesNotMatch(
    migrationSql,
    /platform_secrets|secret_versions|ciphertext/,
  );
});

test('052 stores version-scoped credential breakers without changing run_waiting claim reasons', () => {
  assert.match(
    breakerMigrationSql,
    /CREATE TABLE auth_profile_login_breakers[\s\S]*?PRIMARY KEY \(project_id, auth_profile_id, auth_profile_version\)/,
  );
  assert.match(
    breakerMigrationSql,
    /FOREIGN KEY \(project_id, auth_profile_id, auth_profile_version\)\s+REFERENCES auth_profile_versions\(project_id, auth_profile_id, version\)/,
  );
  assert.match(breakerMigrationSql, /reason_code text NOT NULL CHECK/);
  assert.doesNotMatch(
    breakerMigrationSql,
    /CREATE OR REPLACE FUNCTION run_waiting/,
  );
  assert.doesNotMatch(migrationSql, /auth_profile_login_breakers/);
});

test('055_run_waiting_sign_in_busy.sql replaces run_waiting with auth_sign_in_busy, backoff/queue since semantics, and 051 invariants', () => {
  const migrationFiles = readdirSync(migrationsDir);
  assert.ok(migrationFiles.includes('055_run_waiting_sign_in_busy.sql'));
  // 054 is another change; only require that nothing between 051 and 055
  // also replaces run_waiting (055 must stay the newest definition).
  assert.deepEqual(
    migrationFiles
      .filter(
        (name) =>
          name.endsWith('.sql') && name <= '055_run_waiting_sign_in_busy.sql',
      )
      .sort()
      .filter((name) =>
        /CREATE (?:OR REPLACE )?FUNCTION (?:public\.)?run_waiting\(/.test(
          readFileSync(new URL(name, migrationsDir), 'utf8'),
        ),
      ),
    ['051_run_waiting.sql', '055_run_waiting_sign_in_busy.sql'],
  );
  assert.match(
    signInBusyMigrationSql,
    /CREATE OR REPLACE FUNCTION public\.run_waiting\(\s*pid uuid,\s*rids uuid\[\],\s*platform_slots integer DEFAULT 4,\s*project_slots integer DEFAULT 4,\s*control_slots integer DEFAULT 4\s*\)\s*RETURNS TABLE\(\s*run_id uuid,\s*reason text,\s*subreason text,\s*since timestamptz,\s*waited_ms bigint,\s*cooldown_until timestamptz,\s*available_at timestamptz,\s*max_wait_ms bigint,\s*deadline_at timestamptz,\s*model_outage_active boolean\s*\)\s*LANGUAGE sql STABLE SECURITY DEFINER\s+SET search_path TO pg_catalog, public\s+SET plan_cache_mode TO force_custom_plan/,
  );
  assert.match(signInBusyMigrationSql, /slot_counts AS MATERIALIZED \(/);
  assert.match(signInBusyMigrationSql, /active_eval AS MATERIALIZED \(/);
  assert.match(signInBusyMigrationSql, /decided AS MATERIALIZED \(/);
  // Keep inner per-job classification/backoff CTEs materialized so PG 18 does
  // not inline and duplicate auth_execution_sessions / task_leases subplans.
  assert.match(signInBusyMigrationSql, /classified AS MATERIALIZED \(/);
  assert.match(signInBusyMigrationSql, /backoff_jobs AS MATERIALIZED \(/);
  assert.match(signInBusyMigrationSql, /backoff_times AS MATERIALIZED \(/);
  assert.match(
    signInBusyMigrationSql,
    /SELECT public\.can_project\(pid, 'viewer'\) AS allowed/,
  );
  assert.match(
    signInBusyMigrationSql,
    /REVOKE ALL ON FUNCTION public\.run_waiting\(uuid, uuid\[\], integer, integer, integer\) FROM PUBLIC/,
  );
  assert.match(
    signInBusyMigrationSql,
    /GRANT EXECUTE ON FUNCTION public\.run_waiting\(uuid, uuid\[\], integer, integer, integer\) TO localqa_app/,
  );
  assert.match(signInBusyMigrationSql, /THEN 'auth_sign_in_busy'/);
  // contentionSince is only cast after pg_input_is_valid accepts it, so one
  // bad value cannot fail the page; the busy flag does not depend on it.
  assert.match(
    signInBusyMigrationSql,
    /AND pg_input_is_valid\(c\.result->'signInRetry'->>'contentionSince', 'timestamptz'\)\s+THEN LEAST\(now_ts\.ts, \(c\.result->'signInRetry'->>'contentionSince'\)::timestamptz\)/,
  );
  assert.equal(
    signInBusyMigrationSql.match(/'contentionSince'\)::timestamptz/g)?.length,
    1,
  );
  // The busy flag must never be NULL: NOT NULL would drop ordinary backoff
  // jobs (NULL result / no signInRetry) from the retry_backoff aggregates.
  assert.match(
    signInBusyMigrationSql,
    /COALESCE\(\s+rj\.status = 'queued'[\s\S]*?,\s+false\s+\) AS sign_in_contention/,
  );
  assert.doesNotMatch(
    signInBusyMigrationSql.slice(
      signInBusyMigrationSql.indexOf('AS sign_in_contention'),
      signInBusyMigrationSql.indexOf('backoff_jobs AS MATERIALIZED'),
    ),
    /contentionSince/,
  );
  assert.match(
    signInBusyMigrationSql,
    /WHEN 'auth_sign_in_busy' THEN 'sign_in_contention'/,
  );
  // 055 is already deployed and retains its legacy capped SQL projection;
  // the TypeScript DTO intentionally discards that cap and recomputes elapsed
  // contention from the persisted since timestamp.
  assert.match(
    signInBusyMigrationSql,
    /WHEN 'auth_sign_in_busy' THEN 600000::bigint/,
  );
  assert.match(
    signInBusyMigrationSql,
    /WHEN 'auth_sign_in_busy' THEN d\.sign_in_busy_since \+ interval '600 seconds'/,
  );
  assert.match(
    signInBusyMigrationSql,
    /LEAST\(\s*600000::bigint,[\s\S]*?d\.now_at - d\.sign_in_busy_since/,
  );
  // Ownership-scoped O(1) lookups for sign-in contention and lease release
  assert.match(
    signInBusyMigrationSql,
    /FROM public\.auth_execution_sessions aes\s+WHERE aes\.project_id = rj\.project_id\s+AND aes\.task_id = rj\.id\s+AND aes\.fencing_token = rj\.fencing_token/,
  );
  assert.match(
    signInBusyMigrationSql,
    /FROM public\.task_leases tl\s+WHERE tl\.project_id = c\.project_id\s+AND tl\.task_id = c\.id\s+AND tl\.fencing_token = c\.fencing_token/,
  );
  // Preserves security & declarative boundaries
  assert.doesNotMatch(
    signInBusyMigrationSql,
    /FROM public\.auth_profile_run_locks/,
  );
  assert.doesNotMatch(signInBusyMigrationSql, /auth_profile_login_breakers/);
  assert.doesNotMatch(
    signInBusyMigrationSql,
    /platform_secrets|secret_versions|ciphertext/,
  );
  assert.doesNotMatch(
    signInBusyMigrationSql,
    /FROM\s+(?:pg_catalog\.)?pg_(?:stat_activity|locks)/,
  );
});

test('buildRunWaitingDto shows 60-minute FIFO sign-in contention and retry-backoff current-window semantics', () => {
  assert.ok(RUN_WAITING_REASONS.includes('auth_sign_in_busy'));
  assert.equal(RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS, 3_600_000);
  const nowMs = Date.parse('2026-12-08T08:17:50.000Z');

  const busy = buildRunWaitingDto(
    {
      run_id: '00000000-0000-4000-8000-000000000011',
      reason: 'auth_sign_in_busy',
      subreason: 'sign_in_contention',
      since: '2026-12-08T08:15:50.000Z',
      waited_ms: '120000',
      cooldown_until: null,
      available_at: '2026-12-08T08:18:05.000Z',
      max_wait_ms: '600000',
      deadline_at: '2026-12-08T08:25:50.000Z',
      model_outage_active: false,
    },
    nowMs,
  );
  assert.equal(busy?.reason, 'auth_sign_in_busy');
  assert.equal(busy?.waitedMs, 120_000);
  assert.equal(busy?.maxWaitMs, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
  assert.equal(busy?.since, '2026-12-08T08:15:50.000Z');
  assert.equal(busy?.availableAt, '2026-12-08T08:18:05.000Z');
  assert.equal(busy?.deadlineAt, '2026-12-08T09:15:50.000Z');
  assert.equal(busy?.cooldownUntil, null);
  assert.equal(busy?.summary, '同一账号正被其他任务使用');
  assert.equal(
    busy?.detail,
    '同一账号正被其他任务使用（正在登录，或独占运行占用），本任务预计 15 秒后重试登录；登录空闲后按队列顺序继续（已累计等待 2 分钟 / 最长 1 小时，最迟 58 分钟后按登录未成功处理；排队期间不占用执行租约或活跃预算）。',
  );

  // Default maxWaitMs and due retry / reached deadline degrade cleanly
  const due = buildRunWaitingDto(
    {
      run_id: '00000000-0000-4000-8000-000000000012',
      reason: 'auth_sign_in_busy',
      subreason: 'sign_in_contention',
      since: '2026-12-08T08:07:50.000Z',
      waited_ms: 600_000,
      cooldown_until: null,
      available_at: '2026-12-08T08:17:45.000Z',
      max_wait_ms: null,
      deadline_at: '2026-12-08T08:17:50.000Z',
      model_outage_active: false,
    },
    nowMs,
  );
  assert.equal(due?.maxWaitMs, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
  assert.equal(due?.deadlineAt, '2026-12-08T09:07:50.000Z');
  assert.equal(
    due?.detail,
    '同一账号正被其他任务使用（正在登录，或独占运行占用），本任务即将重试登录；登录空闲后按队列顺序继续（已累计等待 10 分钟 / 最长 1 小时，最迟 50 分钟后按登录未成功处理；排队期间不占用执行租约或活跃预算）。',
  );

  // Unreadable contentionSince: since/deadline unknown, no elapsed time claimed.
  const unknown = buildRunWaitingDto(
    {
      run_id: '00000000-0000-4000-8000-000000000014',
      reason: 'auth_sign_in_busy',
      subreason: 'sign_in_contention',
      since: null,
      waited_ms: '0',
      cooldown_until: null,
      available_at: '2026-12-08T08:18:05.000Z',
      max_wait_ms: '600000',
      deadline_at: null,
      model_outage_active: false,
    },
    nowMs,
  );
  assert.equal(unknown?.reason, 'auth_sign_in_busy');
  assert.equal(unknown?.since, null);
  assert.equal(unknown?.deadlineAt, null);
  assert.equal(unknown?.maxWaitMs, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
  assert.equal(unknown?.waitedMs, 0);
  assert.equal(
    unknown?.detail,
    '同一账号正被其他任务使用（正在登录，或独占运行占用），本任务预计 15 秒后重试登录；登录空闲后按队列顺序继续（最长等待 1 小时，最迟 1 小时后按登录未成功处理；排队期间不占用执行租约或活跃预算）。',
  );

  const backoff = buildRunWaitingDto(
    {
      run_id: '00000000-0000-4000-8000-000000000013',
      reason: 'retry_backoff',
      subreason: 'transient_retry',
      since: '2026-12-08T08:17:40.000Z',
      waited_ms: 10_000,
      cooldown_until: null,
      available_at: '2026-12-08T08:18:00.000Z',
      max_wait_ms: null,
      deadline_at: null,
      model_outage_active: false,
    },
    nowMs,
  );
  assert.equal(backoff?.reason, 'retry_backoff');
  assert.equal(backoff?.maxWaitMs, null);
  assert.equal(backoff?.deadlineAt, null);
  assert.match(
    backoff?.detail ?? '',
    /预计 10 秒后自动重试（本次退避已等 10 秒）/,
  );
});

test('readRunWaitingMap separates provider RATE_LIMITED retries from 055 auth contention without a current session', async () => {
  const runId = '00000000-0000-4000-8000-000000000020';
  const now = Date.parse('2026-12-08T08:18:00.000Z');
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.startsWith('SELECT\n           run_id'))
        return {
          rows: [
            {
              run_id: runId,
              reason: 'auth_sign_in_busy',
              subreason: 'sign_in_contention',
              since: '2026-12-08T08:17:50.000Z',
              waited_ms: '10000',
              cooldown_until: null,
              available_at: '2026-12-08T08:18:15.000Z',
              max_wait_ms: '600000',
              deadline_at: null,
              model_outage_active: false,
            },
          ],
        };
      if (sql.includes('run_waiting_sign_in_sources'))
        return {
          rows: [
            {
              run_id: runId,
              has_contention: false,
              has_provider: true,
              provider_since: '2026-12-08T08:17:30.000Z',
              provider_available_at: '2026-12-08T08:18:15.000Z',
            },
          ],
        };
      return { rows: [] };
    },
  };
  const map = await readRunWaitingMap(
    client,
    '00000000-0000-4000-8000-000000000001',
    [runId],
    {},
    now,
  );
  const waiting = map.get(runId)?.waiting;
  assert.equal(waiting?.reason, 'retry_backoff');
  assert.equal(waiting?.since, '2026-12-08T08:17:30.000Z');
  assert.equal(waiting?.waitedMs, 30_000);
  assert.equal(waiting?.maxWaitMs, null);
  assert.equal(waiting?.deadlineAt, null);
  assert.equal(
    queries.filter(({ sql }) => sql.includes('run_waiting_sign_in_sources'))
      .length,
    1,
  );
});

test('063 exposes only source-aware retry timing through a viewer-authorized SECURITY DEFINER function', () => {
  assert.ok(
    readdirSync(migrationsDir).includes('063_run_waiting_sign_in_sources.sql'),
  );
  assert.match(
    signInSourceMigrationSql,
    /ALTER TABLE public\.task_leases\s+ADD COLUMN IF NOT EXISTS claimed_at timestamptz NOT NULL DEFAULT '-infinity'::timestamptz;\s+ALTER TABLE public\.task_leases\s+ALTER COLUMN claimed_at SET DEFAULT clock_timestamp\(\)/,
  );
  assert.match(
    signInSourceMigrationSql,
    /CREATE OR REPLACE FUNCTION public\.run_waiting_sign_in_sources\(\s*pid uuid,\s*rids uuid\[\]\s*\)\s*RETURNS TABLE\(\s*run_id uuid,\s*has_contention boolean,\s*has_provider boolean,\s*provider_since timestamptz,\s*provider_available_at timestamptz\s*\)\s*LANGUAGE sql STABLE SECURITY DEFINER\s+SET search_path TO pg_catalog, public\s+SET row_security TO off/,
  );
  assert.match(
    signInSourceMigrationSql,
    /SELECT public\.can_project\(pid, 'viewer'\) AS allowed/,
  );
  assert.match(
    signInSourceMigrationSql,
    /public\.run_visible\(pid,j\.run_id\)/,
  );
  assert.match(signInSourceMigrationSql, /j\.run_id=ANY\(rids\[1:200\]\)/);
  assert.match(signInSourceMigrationSql, /j\.status='queued'/);
  assert.match(signInSourceMigrationSql, /c\.retry->>'source'='provider'/);
  assert.match(
    signInSourceMigrationSql,
    /REVOKE ALL ON FUNCTION public\.run_waiting_sign_in_sources\(uuid, uuid\[\]\) FROM PUBLIC/,
  );
  assert.match(
    signInSourceMigrationSql,
    /GRANT EXECUTE ON FUNCTION public\.run_waiting_sign_in_sources\(uuid, uuid\[\]\) TO localqa_app/,
  );
  assert.doesNotMatch(
    signInSourceMigrationSql,
    /platform_secrets|secret_versions|ciphertext/,
  );
});

test('readRunWaitingMap deduplicates IDs, normalizes slot limits, and skips empty batches', async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      if (/SAVEPOINT run_waiting_read$/.test(sql)) return { rows: [] };
      calls.push({ sql, params });
      return {
        rows: [
          {
            run_id: '00000000-0000-4000-8000-000000000010',
            reason: 'browser_slots_full',
            subreason: 'platform_browser_slots',
            since: new Date('2026-12-07T08:00:00.000Z'),
            waited_ms: '42000',
            cooldown_until: null,
            available_at: null,
            max_wait_ms: null,
            deadline_at: null,
            model_outage_active: false,
          },
        ],
      };
    },
  };

  const empty = await readRunWaitingMap(
    client,
    '00000000-0000-4000-8000-000000000001',
    [],
  );
  assert.equal(empty.size, 0);
  assert.equal(calls.length, 0);

  const map = await readRunWaitingMap(
    client,
    '00000000-0000-4000-8000-000000000001',
    [
      '00000000-0000-4000-8000-000000000010',
      '00000000-0000-4000-8000-000000000010',
    ],
    { platformSlots: 12 },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, [
    '00000000-0000-4000-8000-000000000001',
    ['00000000-0000-4000-8000-000000000010'],
    12,
    12,
    12,
  ]);
  const hit = map.get('00000000-0000-4000-8000-000000000010');
  assert.equal(hit?.waiting?.reason, 'browser_slots_full');
  assert.equal(hit?.waiting?.waitedMs, 42_000);
  assert.equal(hit?.modelOutageActive, false);

  assert.equal(
    isRunWaitingCandidate({ status: 'queued', terminationReason: null }),
    true,
  );
  assert.equal(
    isRunWaitingCandidate({ status: 'running', terminationReason: null }),
    true,
  );
  assert.equal(
    isRunWaitingCandidate({
      status: 'running',
      terminationReason: 'budget_limit',
    }),
    false,
  );
  assert.equal(
    isRunWaitingCandidate({
      status: 'awaiting_input',
      terminationReason: null,
    }),
    false,
  );
  assert.equal(
    buildRunWaitingDto({
      run_id: '00000000-0000-4000-8000-000000000010',
      reason: null,
      subreason: null,
      since: null,
      waited_ms: 0,
      cooldown_until: null,
      available_at: null,
      max_wait_ms: null,
      deadline_at: null,
      model_outage_active: false,
    }),
    null,
  );
  assert.deepEqual(
    await decorateRunsWithWaiting(
      client,
      '00000000-0000-4000-8000-000000000001',
      [],
    ),
    [],
  );
});
