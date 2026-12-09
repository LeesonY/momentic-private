import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const sql = readFileSync(
  new URL('../migrations/057_auth_state_epoch_uniqueness.sql', import.meta.url),
  'utf8',
);

test('057 preserves immutable revoked auth states by allowing one capture row per run epoch', () => {
  assert.match(sql, /DROP CONSTRAINT run_auth_states_project_id_run_id_key/);
  assert.match(sql, /UNIQUE \(project_id, run_id, auth_epoch\)/);
  assert.doesNotMatch(sql, /DROP TABLE|DELETE FROM run_auth_states/i);
});
