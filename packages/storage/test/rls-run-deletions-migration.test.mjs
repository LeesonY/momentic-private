import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const migration = readFileSync(
  new URL(
    '../migrations/062_rls_run_deletions_and_indexes.sql',
    import.meta.url,
  ),
  'utf8',
);
const repositories = readFileSync(
  new URL('../src/repositories.ts', import.meta.url),
  'utf8',
);

test('062 migration defines transactional DDL, leak-free InitPlan helpers, Layer A policies, Layer B functions, and P31 indexes', () => {
  // Executed inside a single migration transaction: CONCURRENTLY is forbidden.
  assert.doesNotMatch(
    migration,
    /\bCONCURRENTLY\b/i,
    '062 must not contain CONCURRENTLY',
  );
  // worker_scope policies must remain untouched.
  assert.doesNotMatch(
    migration,
    /ALTER\s+POLICY\s+worker_scope|DROP\s+POLICY[\s\S]*?worker_scope/i,
    '062 must not alter or drop worker_scope policies',
  );
  // 026 admin_write on run_sessions must remain untouched.
  assert.doesNotMatch(
    migration,
    /(?:ALTER|DROP)\s+POLICY[\s\S]*?admin_write\s+ON\s+(?:public\.)?run_sessions/i,
    '062 must keep 026 admin_write on run_sessions untouched',
  );

  // A. Helper functions.
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.can_project\(\s*pid uuid,\s*minimum text DEFAULT 'viewer'\s*\)[\s\S]*?SET row_security TO off[\s\S]*?RETURN COALESCE\(/,
  );
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.run_visible\(pid uuid, rid uuid\)[\s\S]*?SET row_security TO off[\s\S]*?rid IS NULL/,
  );
  assert.doesNotMatch(
    migration,
    /CREATE OR REPLACE FUNCTION public\.run_visible\(pid uuid, rid uuid\)[\s\S]*?\bSTRICT\b[\s\S]*?AS \$\$/i,
    'run_visible must remain non-STRICT so rid IS NULL falls back to can_project(pid)',
  );
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.deleted_project_ids\(\)\s*RETURNS uuid\[\][\s\S]*?SET row_security TO off[\s\S]*?WHEN public\.is_admin\(\) THEN COALESCE\([\s\S]*?ELSE '\{\}'::uuid\[\][\s\S]*?REVOKE ALL ON FUNCTION public\.deleted_project_ids\(\) FROM PUBLIC;\s*GRANT EXECUTE ON FUNCTION public\.deleted_project_ids\(\) TO localqa_app;/,
  );
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.active_member_project_ids\(\s*minimum text DEFAULT 'viewer'\s*\)\s*RETURNS uuid\[\][\s\S]*?SET row_security TO off[\s\S]*?NOT u\.disabled[\s\S]*?p\.deleted_at IS NULL[\s\S]*?REVOKE ALL ON FUNCTION public\.active_member_project_ids\(text\) FROM PUBLIC;\s*GRANT EXECUTE ON FUNCTION public\.active_member_project_ids\(text\) TO localqa_app;/,
  );
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.can_delete_run\(pid uuid, rid uuid\)\s*RETURNS boolean[\s\S]*?SET row_security TO off[\s\S]*?WHEN public\.can_project\(pid, 'owner'\) THEN[\s\S]*?r\.status IN \('completed', 'cancelled', 'failed'\)[\s\S]*?NOT EXISTS \([\s\S]*?FROM public\.run_deletions d[\s\S]*?REVOKE ALL ON FUNCTION public\.can_delete_run\(uuid, uuid\) FROM PUBLIC;\s*GRANT EXECUTE ON FUNCTION public\.can_delete_run\(uuid, uuid\) TO localqa_app;/,
  );

  // B. Layer A RLS policy rewrites across all 27 target tables.
  for (const table of [
    'run_cases',
    'jobs',
    'case_attempts',
    'run_context_versions',
    'run_model_bindings',
    'run_knowledge_bindings',
    'run_budgets',
    'budget_reservations',
    'page_snapshots',
    'controls',
    'steps',
    'findings',
    'reproductions',
    'artifacts',
    'exports',
    'input_requests',
    'run_messages',
    'run_events',
    'model_requests',
  ]) {
    assert.match(
      migration,
      new RegExp(`'${table}'`),
      `062 should include ${table} in the standard run-scoped member_read loop`,
    );
  }
  assert.match(migration, /ALTER POLICY member_read ON public\.runs\b/);
  assert.match(
    migration,
    /ALTER POLICY member_read ON public\.action_intents[\s\S]*?\(\(SELECT public\.is_admin\(\)\) OR auth_session_id IS NULL\)/,
  );
  assert.match(
    migration,
    /ALTER POLICY member_read ON public\.schedule_occurrences[\s\S]*?run_id IS NULL\s*OR NOT EXISTS/,
  );
  assert.match(migration, /ALTER POLICY member_read ON public\.run_sessions\b/);
  assert.match(
    migration,
    /ALTER POLICY session_update ON public\.run_sessions[\s\S]*?active_member_project_ids\('operator'\)[\s\S]*?WITH CHECK[\s\S]*?active_member_project_ids\('operator'\)/,
  );
  assert.match(
    migration,
    /ALTER POLICY notification_deliveries_read ON public\.notification_deliveries\b/,
  );
  assert.match(
    migration,
    /ALTER POLICY notification_deliveries_insert ON public\.notification_deliveries[\s\S]*?active_member_project_ids\('operator'\)/,
  );
  assert.match(
    migration,
    /ALTER POLICY notification_deliveries_update ON public\.notification_deliveries[\s\S]*?USING[\s\S]*?active_member_project_ids\('operator'\)[\s\S]*?WITH CHECK[\s\S]*?active_member_project_ids\('operator'\)[\s\S]*?NOT EXISTS/,
  );
  assert.match(migration, /ALTER POLICY member_read ON public\.verdicts\b/);
  assert.match(
    migration,
    /ALTER POLICY invalidation_read ON public\.verdict_invalidations\b/,
  );
  assert.match(
    migration,
    /ALTER POLICY deletion_read ON public\.run_deletions\b/,
  );
  assert.match(
    migration,
    /ALTER POLICY deletion_write ON public\.run_deletions[\s\S]*?WITH CHECK \([\s\S]*?public\.can_project\(project_id, 'owner'\)[\s\S]*?deleted_by = public\.actor_id\(\)[\s\S]*?public\.can_delete_run\(project_id, run_id\)/,
  );

  // C. Layer B SECURITY DEFINER scoped functions.
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.run_stats\(pid uuid, rids uuid\[\]\)[\s\S]*?public\.worker_project\(pid\)\s*OR \(public\.can_project\(pid, 'viewer'\) AND public\.run_visible\(pid, r\.id\)\)/,
  );
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.run_final_valid_verdicts\(\s*pid uuid,\s*rid uuid,\s*cids uuid\[\] DEFAULT NULL\s*\)\s*RETURNS TABLE\(\s*id uuid,\s*project_id uuid,\s*run_id uuid,\s*case_id uuid,\s*attempt_id uuid,\s*document jsonb\s*\)[\s\S]*?SET row_security TO off[\s\S]*?SET plan_cache_mode TO force_custom_plan[\s\S]*?WITH visible AS MATERIALIZED[\s\S]*?GRANT EXECUTE ON FUNCTION public\.run_final_valid_verdicts\(uuid, uuid, uuid\[\]\)\s*TO localqa_app, localqa_worker;/,
  );
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION public\.run_case_records\(\s*pid uuid,\s*rid uuid,\s*cids uuid\[\] DEFAULT NULL\s*\)\s*RETURNS TABLE\(\s*id uuid,\s*project_id uuid,\s*run_id uuid,\s*definition jsonb,\s*verdict jsonb,\s*outcome text\s*\)[\s\S]*?SET row_security TO off[\s\S]*?SET plan_cache_mode TO force_custom_plan[\s\S]*?WITH visible AS MATERIALIZED[\s\S]*?WHEN att\.has_attempt THEN 'inconclusive'[\s\S]*?LEFT JOIN LATERAL \(\s*SELECT true AS has_attempt\s*FROM public\.case_attempts ca\s*WHERE v\.document IS NULL\s*AND ca\.project_id = pid\s*AND ca\.run_id = rid\s*AND ca\.case_id = c\.id[\s\S]*?LIMIT 1\s*\) att ON v\.document IS NULL[\s\S]*?ORDER BY c\.id[\s\S]*?GRANT EXECUTE ON FUNCTION public\.run_case_records\(uuid, uuid, uuid\[\]\)\s*TO localqa_app, localqa_worker;/,
  );
  assert.doesNotMatch(
    migration,
    /WHEN EXISTS \(\s*SELECT 1\s*FROM public\.case_attempts ca/,
    'run_case_records must use indexed LEFT JOIN LATERAL instead of targetlist EXISTS on case_attempts',
  );

  // D. P31 missing indexes.
  for (const index of [
    'auth_success_gates_session',
    'model_requests_project_run_request',
    'model_requests_project_reservation',
    'input_requests_run_pending',
    'input_requests_project_pending',
    'budget_reservations_reserved_task',
    'reproductions_project_run',
  ]) {
    assert.match(
      migration,
      new RegExp(`CREATE INDEX IF NOT EXISTS ${index}\\b`),
      `${index} should be created idempotently`,
    );
  }
});

test('RunRepository.summary queries public.run_case_records', () => {
  assert.match(
    repositories,
    /async summary\([\s\S]*?SELECT NULLIF\(outcome, 'not_run'\) AS status FROM public\.run_case_records\(\$1, \$2\)/,
  );
});
