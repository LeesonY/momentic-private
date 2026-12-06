// Static checks on 049. Behaviour (deletes, retention, RLS, concurrency) is
// covered against real PostgreSQL in secret-lifecycle.pg.integration.mjs.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const dir = new URL('../migrations/', import.meta.url);
const sql = readFileSync(
  new URL('049_secret_lifecycle_cleanup.sql', dir),
  'utf8',
);

/** Top-level statements, with comments and $$ function bodies removed. */
function topLevelStatements(text) {
  return text
    .replace(/\$\$[\s\S]*?\$\$/g, "''")
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((statement) => statement.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

test('049 never rewrites or deletes existing rows at migration time', () => {
  const statements = topLevelStatements(sql);
  assert.ok(statements.length > 10);
  for (const statement of statements)
    assert.doesNotMatch(statement, /^(DELETE|UPDATE|INSERT|TRUNCATE|COPY)\b/i);
});

test('049 drops only the three history-to-secret keys and no data', () => {
  const statements = topLevelStatements(sql);
  const dropped = statements
    .flatMap((statement) => [...statement.matchAll(/DROP CONSTRAINT (\w+)/gi)])
    .map((match) => match[1])
    .sort();
  assert.deepEqual(dropped, [
    'auth_execution_sessions_import_auth_state_id_fkey',
    'auth_import_grants_auth_state_id_fkey',
    'auth_profile_versions_project_id_secret_id_secret_version_fkey',
    'model_profile_versions_credential_id_fkey',
    'runs_project_id_raw_url_secret_id_raw_url_secret_version_fkey',
  ]);
  // The two run-auth-state keys are re-added with an ON DELETE action.
  for (const name of [
    'auth_execution_sessions_import_auth_state_id_fkey',
    'auth_import_grants_auth_state_id_fkey',
  ])
    assert.match(sql, new RegExp(`ADD CONSTRAINT ${name}`));
  for (const statement of statements) {
    assert.doesNotMatch(statement, /\bDROP (TABLE|COLUMN|SCHEMA|POLICY)\b/i);
    assert.doesNotMatch(statement, /\bproject_integrations\b/i);
  }
});

test('049 keeps every new reference checked at insert time', () => {
  assert.ok(readdirSync(dir).includes('049_secret_lifecycle_cleanup.sql'));
  for (const trigger of [
    'model_version_credential_exists',
    'auth_version_secret_exists',
    'run_raw_url_secret_exists',
    'live_run_auth_binding',
  ])
    assert.match(sql, new RegExp(`CREATE TRIGGER ${trigger}\\b`));
  assert.match(sql, /RAISE EXCEPTION 'AUTH_PROFILE_CHANGED'/);
});
