-- 061: replace hot project-wide DISTINCT ON reads with a run-scoped LATERAL
-- lookup. The legacy security-invoker view remains for compatibility, while
-- high-frequency consumers select only the requested run/cases. In particular,
-- this narrows the existing run_visible()/run_deletions RLS gate from all
-- project verdict/attempt rows to the selected run's cases.

-- Latest non-reproducer attempt lookup, its verdict, and common correlated
-- filters. CREATE INDEX (not CONCURRENTLY) is intentional: deploy/66 now stops
-- the old services before migrations, so DDL can take its normal table locks
-- without racing application writes. These indexes are idempotent and retain
-- all history.
CREATE INDEX IF NOT EXISTS case_attempts_project_case_latest
  ON case_attempts(project_id, case_id, attempt_number DESC)
  INCLUDE (id, run_id, task_id);
CREATE INDEX IF NOT EXISTS case_attempts_project_run_task
  ON case_attempts(project_id, run_id, task_id);
CREATE INDEX IF NOT EXISTS verdicts_project_case_valid
  ON verdicts(project_id, case_id, attempt_id)
  WHERE valid;
CREATE INDEX IF NOT EXISTS auth_success_gates_project_session
  ON auth_success_gates(project_id, auth_session_id);
CREATE INDEX IF NOT EXISTS model_requests_reserved_task
  ON model_requests(project_id, task_id)
  WHERE status = 'reserved';
CREATE INDEX IF NOT EXISTS input_requests_project_run
  ON input_requests(project_id, run_id);
CREATE INDEX IF NOT EXISTS run_messages_project_run
  ON run_messages(project_id, run_id);

-- Keep the run_stats contract and authorization semantics. Its SECURITY DEFINER
-- owner already bypasses row policies after checking project/run visibility;
-- now it starts from visible runs/cases and probes the latest attempt through
-- the indexes above instead of joining final_valid_verdicts project-wide.
CREATE OR REPLACE FUNCTION public.run_stats(pid uuid, rids uuid[])
RETURNS TABLE(
  run_id uuid,
  cases integer,
  passed integer,
  issues integer,
  blocked integer,
  findings integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
SET plan_cache_mode TO force_custom_plan
AS $$
  WITH visible AS MATERIALIZED (
    SELECT r.id, r.project_id
      FROM public.runs r
     WHERE r.project_id = pid
       AND r.id = ANY(rids)
       AND ((public.can_project(pid, 'viewer') AND public.run_visible(pid, r.id))
            OR public.worker_project(pid))
  ), judged AS (
    SELECT c.run_id, v.document->>'status' AS status
      FROM visible
      JOIN public.run_cases c
        ON c.project_id = visible.project_id AND c.run_id = visible.id
      JOIN LATERAL (
        SELECT verdict.document
          FROM (
            SELECT a.id AS attempt_id
              FROM public.case_attempts a
              JOIN public.jobs j
                ON j.project_id = a.project_id AND j.id = a.task_id
             WHERE a.project_id = c.project_id
               AND a.run_id = c.run_id
               AND a.case_id = c.id
               AND j.role <> 'reproducer'
             ORDER BY a.attempt_number DESC
             LIMIT 1
          ) latest
          JOIN public.verdicts verdict
            ON verdict.project_id = c.project_id
           AND verdict.case_id = c.id
           AND verdict.attempt_id = latest.attempt_id
           AND verdict.valid
         WHERE NOT EXISTS (
           SELECT 1
             FROM public.verdict_invalidations i
            WHERE i.project_id = verdict.project_id
              AND i.verdict_id = verdict.id
         )
      ) v ON TRUE
  )
  SELECT visible.id,
         (SELECT count(*)::int
            FROM public.run_cases c
           WHERE c.project_id = visible.project_id AND c.run_id = visible.id),
         (SELECT count(*)::int FROM judged
           WHERE judged.run_id = visible.id AND judged.status = 'passed'),
         (SELECT count(*)::int FROM judged
           WHERE judged.run_id = visible.id AND judged.status = 'issue_found'),
         (SELECT count(*)::int FROM judged
           WHERE judged.run_id = visible.id AND judged.status = 'blocked'),
         (SELECT count(*)::int
            FROM public.findings f
           WHERE f.project_id = visible.project_id
             AND f.run_id = visible.id
             AND COALESCE(f.document->>'triageDisposition', 'open') <> 'duplicate')
    FROM visible
$$;
REVOKE ALL ON FUNCTION public.run_stats(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_stats(uuid, uuid[])
  TO localqa_app, localqa_worker;

COMMENT ON FUNCTION public.run_stats(uuid, uuid[]) IS
  'Run counts using indexed, per-case latest non-reproducer verdict lookups; preserves run_stats visibility and verdict semantics.';
COMMENT ON VIEW public.final_valid_verdicts IS
  'Compatibility view. Hot run-scoped consumers use indexed LATERAL lookups instead of this project-wide DISTINCT ON view.';
