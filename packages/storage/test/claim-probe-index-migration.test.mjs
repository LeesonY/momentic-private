import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const migration = readFileSync(
  new URL('../migrations/053_project_claim_probe_index.sql', import.meta.url),
  'utf8',
);

test('053 adds a partial index for project-scoped due-job probes', () => {
  assert.match(
    migration,
    /CREATE INDEX jobs_claim_probe_project\s+ON jobs\(project_id, available_at, run_id, id\)\s+WHERE status = 'queued'/,
  );
});
