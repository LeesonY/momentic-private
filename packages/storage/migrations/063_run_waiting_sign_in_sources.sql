-- 063: source-aware projection for auth_sign_in_busy rows returned by the
-- already-deployed 055 run_waiting() function. 055 cannot be edited in place on
-- next/test, but its SQL predates signInRetry.source='provider' and therefore
-- mislabels provider RATE_LIMITED retries that have no auth session row.
-- jobs.started_at is cumulative across requeues. Add a per-fence claim time;
-- historical leases get -infinity so they cannot impersonate fresh queue polls.
ALTER TABLE public.task_leases
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz NOT NULL DEFAULT '-infinity'::timestamptz;
ALTER TABLE public.task_leases
  ALTER COLUMN claimed_at SET DEFAULT clock_timestamp();

CREATE OR REPLACE FUNCTION public.run_waiting_sign_in_sources(
  pid uuid,
  rids uuid[]
)
RETURNS TABLE(
  run_id uuid,
  has_contention boolean,
  has_provider boolean,
  provider_since timestamptz,
  provider_available_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
  WITH authz AS MATERIALIZED (
    SELECT public.can_project(pid, 'viewer') AS allowed
  ), candidates AS MATERIALIZED (
    SELECT j.project_id, j.run_id, j.id, j.fencing_token, j.available_at,
           j.result->'signInRetry' AS retry,
           CASE
             WHEN COALESCE(j.result->'signInRetry'->>'providerRetries','')
                    ~ '^[0-9]{1,6}$'
               THEN CASE (j.result->'signInRetry'->>'providerRetries')::integer
                 WHEN 1 THEN 20
                 WHEN 2 THEN 60
                 WHEN 3 THEN 180
                 ELSE CASE
                   WHEN (j.result->'signInRetry'->>'providerRetries')::integer > 3
                     THEN 180
                   ELSE 20
                 END
               END
             ELSE 20
           END AS provider_delay_seconds
    FROM public.jobs j
    JOIN public.runs r ON r.project_id=j.project_id AND r.id=j.run_id
    CROSS JOIN authz
    WHERE authz.allowed
      AND public.run_visible(pid,j.run_id)
      AND j.project_id=pid
      AND r.status IN ('queued','running')
      AND r.termination_reason IS NULL
      AND j.run_id=ANY(rids[1:200])
      AND j.status='queued'
      AND j.result->'signInRetry'->>'lastCode'='RATE_LIMITED'
  ), grouped AS (
    SELECT c.run_id,
           bool_or(c.retry->>'source' IS DISTINCT FROM 'provider') AS has_contention,
           bool_or(c.retry->>'source'='provider') AS has_provider,
           min(COALESCE(l.released_at,
                        c.available_at-make_interval(secs=>c.provider_delay_seconds)))
             FILTER (WHERE c.retry->>'source'='provider') AS provider_since,
           min(c.available_at) FILTER (WHERE c.retry->>'source'='provider')
             AS provider_available_at
    FROM candidates c
    LEFT JOIN public.task_leases l
      ON l.project_id=c.project_id AND l.task_id=c.id
     AND l.fencing_token=c.fencing_token
    GROUP BY c.run_id
  )
  SELECT g.run_id, g.has_contention, g.has_provider,
         g.provider_since, g.provider_available_at
  FROM grouped g
  CROSS JOIN authz
  WHERE authz.allowed
$$;

REVOKE ALL ON FUNCTION public.run_waiting_sign_in_sources(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_waiting_sign_in_sources(uuid, uuid[]) TO localqa_app;
