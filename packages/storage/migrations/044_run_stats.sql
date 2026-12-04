-- 044_run_stats.sql
-- The case counts shown with every run. Read through final_valid_verdicts
-- (security_invoker) and the joined tables, every row re-ran the row policy
-- functions: about 0.5 s per run, 7-10 s for one page of the run list, and
-- the run list and run views are polled. Every table involved is readable
-- exactly when the run is (project viewer and run visible, or the worker's
-- own project), so that check is made once here and the counts are read
-- directly. The result is the same counts the caller could compute itself.
CREATE FUNCTION run_stats(pid uuid, rids uuid[])
RETURNS TABLE(run_id uuid, cases integer, passed integer, issues integer, blocked integer, findings integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
  WITH visible AS (
    SELECT r.id, r.project_id FROM public.runs r
    WHERE r.project_id = pid AND r.id = ANY(rids)
      AND ((public.can_project(pid, 'viewer') AND public.run_visible(pid, r.id))
           OR public.worker_project(pid))
  ), judged AS (
    SELECT c.run_id, v.document->>'status' AS status
    FROM public.run_cases c
    JOIN public.final_valid_verdicts v ON v.project_id = c.project_id AND v.case_id = c.id
    JOIN visible ON visible.project_id = c.project_id AND visible.id = c.run_id
  )
  SELECT visible.id,
    (SELECT count(*)::int FROM public.run_cases c WHERE c.project_id = visible.project_id AND c.run_id = visible.id),
    (SELECT count(*)::int FROM judged WHERE judged.run_id = visible.id AND judged.status = 'passed'),
    (SELECT count(*)::int FROM judged WHERE judged.run_id = visible.id AND judged.status = 'issue_found'),
    (SELECT count(*)::int FROM judged WHERE judged.run_id = visible.id AND judged.status = 'blocked'),
    (SELECT count(*)::int FROM public.findings f WHERE f.project_id = visible.project_id AND f.run_id = visible.id
       AND COALESCE(f.document->>'triageDisposition', 'open') <> 'duplicate')
  FROM visible
$$;
REVOKE ALL ON FUNCTION run_stats(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION run_stats(uuid, uuid[]) TO localqa_app, localqa_worker;
