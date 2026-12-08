import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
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
