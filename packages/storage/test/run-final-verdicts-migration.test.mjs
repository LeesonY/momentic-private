import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const migration = readFileSync(
  new URL('../migrations/061_run_scoped_final_verdicts.sql', import.meta.url),
  'utf8',
);

test('061 adds scoped LATERAL verdict reads, visibility gates, and hot indexes', () => {
  for (const index of [
    'case_attempts_project_case_latest',
    'case_attempts_project_run_task',
    'verdicts_project_case_valid',
    'auth_success_gates_project_session',
    'model_requests_reserved_task',
    'input_requests_project_run',
    'run_messages_project_run',
  ]) {
    assert.match(
      migration,
      new RegExp(`CREATE INDEX IF NOT EXISTS ${index}\\b`),
      `${index} should be created idempotently`,
    );
  }
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.run_stats\(pid uuid, rids uuid\[\]\)[\s\S]*?SET row_security TO off[\s\S]*?SET plan_cache_mode TO force_custom_plan[\s\S]*?run_visible\(pid, r\.id\)/,
  );
  assert.match(
    migration,
    /JOIN LATERAL \([\s\S]*?FROM public\.case_attempts a[\s\S]*?a\.project_id = c\.project_id[\s\S]*?a\.run_id = c\.run_id[\s\S]*?a\.case_id = c\.id[\s\S]*?j\.role <> 'reproducer'[\s\S]*?ORDER BY a\.attempt_number DESC[\s\S]*?LIMIT 1[\s\S]*?JOIN public\.verdicts verdict[\s\S]*?verdict\.valid[\s\S]*?verdict_invalidations/,
  );
  assert.match(
    migration,
    /COMMENT ON VIEW public\.final_valid_verdicts[\s\S]*?run-scoped consumers[\s\S]*?LATERAL lookups[\s\S]*?DISTINCT ON view/,
  );
});
