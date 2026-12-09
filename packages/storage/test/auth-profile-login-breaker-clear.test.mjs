import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigurationRepository, StorageError } from '../dist/index.js';

const migration = readFileSync(
  new URL(
    '../migrations/058_auth_profile_login_breaker_clear.sql',
    import.meta.url,
  ),
  'utf8',
);

test('058 preserves breaker history, limits runtime reads to open rows, and permits admin updates', () => {
  assert.match(
    migration,
    /ALTER TABLE auth_profile_login_breakers\s+ADD COLUMN cleared_at timestamptz/,
  );
  assert.match(
    migration,
    /CREATE POLICY auth_profile_login_breakers_admin_read[\s\S]*?FOR SELECT TO localqa_app[\s\S]*?is_admin\(\)[\s\S]*?cleared_at IS NULL/,
  );
  assert.match(
    migration,
    /CREATE POLICY auth_profile_login_breakers_admin_update[\s\S]*?FOR UPDATE TO localqa_app[\s\S]*?USING[\s\S]*?is_admin\(\)[\s\S]*?WITH CHECK[\s\S]*?is_admin\(\)/,
  );
  assert.match(
    migration,
    /GRANT UPDATE \(cleared_at\) ON auth_profile_login_breakers TO localqa_app/,
  );
  assert.match(
    migration,
    /CREATE FUNCTION auth_profile_login_breaker_open\([\s\S]*?RETURNS boolean[\s\S]*?SECURITY DEFINER[\s\S]*?row_security TO off[\s\S]*?COALESCE\(public\.is_admin\(\), FALSE\)[\s\S]*?project_role\(requested_project_id\) IS NOT NULL[\s\S]*?worker_project\(requested_project_id\) IS TRUE[\s\S]*?cleared_at IS NULL/,
  );
  assert.match(
    migration,
    /REVOKE ALL ON FUNCTION auth_profile_login_breaker_open\(uuid,uuid,integer\) FROM PUBLIC/,
  );
  assert.match(
    migration,
    /GRANT EXECUTE ON FUNCTION auth_profile_login_breaker_open\(uuid,uuid,integer\)[\s\S]*?TO localqa_app, localqa_worker/,
  );
  assert.match(
    migration,
    /CREATE TRIGGER auth_profile_login_breakers_reopen_cleared/,
  );
  assert.match(
    migration,
    /PERFORM 1 FROM public\.auth_profiles[\s\S]*?FOR UPDATE[\s\S]*?UPDATE public\.auth_profile_login_breakers/,
  );
  assert.match(
    migration,
    /SET cleared_at = NULL,[\s\S]*?source_session_id = NEW\.source_session_id,[\s\S]*?opened_at = NEW\.opened_at/,
  );
  assert.match(migration, /IF FOUND THEN\s+RETURN NULL/);
  assert.doesNotMatch(
    migration,
    /DELETE\s+FROM\s+auth_profile_login_breakers/i,
  );
  assert.doesNotMatch(migration, /UPDATE\s+auth_profiles/i);
});

function repositoryHarness({ admin = true, profile, changedRows = 0 } = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      const compact = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: compact, params });
      if (compact === 'SELECT is_admin() AS allowed')
        return { rows: [{ allowed: admin }], rowCount: 1 };
      if (compact.startsWith('SELECT project_id,version FROM auth_profiles'))
        return { rows: profile ? [profile] : [], rowCount: profile ? 1 : 0 };
      if (compact.startsWith('UPDATE auth_profile_login_breakers'))
        return { rows: [], rowCount: changedRows };
      if (compact.startsWith('INSERT INTO audit_log'))
        return { rows: [], rowCount: 1 };
      throw new Error(`Unexpected SQL: ${compact}`);
    },
  };
  const db = {
    actor: async (_actor, work) => work(client),
  };
  return {
    calls,
    repository: new ConfigurationRepository(db, {}),
  };
}

test('repository clear requires a platform admin before reading or mutating a profile', async () => {
  const { calls, repository } = repositoryHarness({ admin: false });
  await assert.rejects(
    repository.clearAuthProfileLoginBreaker({ userId: 'owner' }, 'profile-1'),
    (error) => error instanceof StorageError && error.code === 'FORBIDDEN',
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, 'SELECT is_admin() AS allowed');
});

test('repository locks the current active profile version, clears only that row, and audits even an absent breaker', async () => {
  const profile = { project_id: 'project-1', version: 7 };
  const { calls, repository } = repositoryHarness({ profile });
  await repository.clearAuthProfileLoginBreaker(
    { userId: 'admin' },
    'profile-1',
  );
  const lock = calls.find((call) =>
    call.sql.startsWith('SELECT project_id,version FROM auth_profiles'),
  );
  assert.match(lock.sql, /deleted_at IS NULL AND NOT revoked FOR UPDATE/);
  assert.deepEqual(lock.params, ['profile-1']);
  const update = calls.find((call) =>
    call.sql.startsWith('UPDATE auth_profile_login_breakers'),
  );
  assert.match(update.sql, /auth_profile_version=\$3 AND cleared_at IS NULL/);
  assert.deepEqual(update.params, ['project-1', 'profile-1', 7]);
  const audit = calls.find((call) =>
    call.sql.startsWith('INSERT INTO audit_log'),
  );
  assert.deepEqual(audit.params, [
    'project-1',
    'auth_profile.login_breaker_cleared',
    'profile-1',
    7,
  ]);
  assert.ok(!calls.some((call) => call.sql.startsWith('UPDATE auth_profiles')));
});

test('repository hides deleted, revoked, or missing profiles without clearing history', async () => {
  const { calls, repository } = repositoryHarness({ profile: undefined });
  await assert.rejects(
    repository.clearAuthProfileLoginBreaker({ userId: 'admin' }, 'profile-1'),
    (error) => error instanceof StorageError && error.code === 'NOT_FOUND',
  );
  assert.ok(
    calls.every(
      (call) => !call.sql.startsWith('UPDATE auth_profile_login_breakers'),
    ),
  );
});
