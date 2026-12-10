-- 062: eliminate per-row RLS plpgsql/SPI overhead on run_deletions and hot
-- project-scoped tables, add SECURITY DEFINER run-scoped query functions for
-- final valid verdicts and case records, and add missing P31 hot-path indexes.
-- Applied inside a single migration transaction (no non-transactional DDL).

-- =============================================================================
-- A. Helper functions: fix NULL boundary on can_project, add row_security=off,
--    and provide leak-free InitPlan array helpers for single-CASE RLS policies.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.can_project(
  pid uuid,
  minimum text DEFAULT 'viewer'
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
DECLARE
  del timestamptz;
BEGIN
  SELECT deleted_at INTO del FROM public.projects WHERE id = pid;
  IF FOUND AND del IS NOT NULL THEN
    RETURN false;
  END IF;
  RETURN COALESCE(
    public.is_admin()
    OR CASE minimum
      WHEN 'owner' THEN public.project_role(pid) = 'owner'
      WHEN 'operator' THEN public.project_role(pid) IN ('owner', 'operator')
      ELSE public.project_role(pid) IN ('owner', 'operator', 'viewer')
    END,
    false
  );
END;
$$;

-- Keep non-STRICT (CALLED ON NULL INPUT) semantics: rid IS NULL returns
-- can_project(pid) without probing run_deletions, and unauthorized callers
-- short-circuit before touching run_deletions.
CREATE OR REPLACE FUNCTION public.run_visible(pid uuid, rid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
  SELECT CASE
    WHEN public.can_project(pid) THEN
      rid IS NULL
      OR NOT EXISTS (
        SELECT 1
          FROM public.run_deletions d
         WHERE d.project_id = pid
           AND d.run_id = rid
      )
    ELSE false
  END;
$$;

-- Non-admins always receive an empty array without reading public.projects,
-- preventing cross-tenant UUID disclosure even if called directly.
CREATE OR REPLACE FUNCTION public.deleted_project_ids()
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
  SELECT CASE
    WHEN public.is_admin() THEN COALESCE(
      (SELECT array_agg(p.id) FROM public.projects p WHERE p.deleted_at IS NOT NULL),
      '{}'::uuid[]
    )
    ELSE '{}'::uuid[]
  END;
$$;
REVOKE ALL ON FUNCTION public.deleted_project_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.deleted_project_ids() TO localqa_app;

-- Active non-deleted project IDs where the current enabled actor holds at
-- least the requested role level. Mirrors can_project()/project_role().
CREATE OR REPLACE FUNCTION public.active_member_project_ids(
  minimum text DEFAULT 'viewer'
)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
  SELECT COALESCE(array_agg(pm.project_id), '{}'::uuid[])
    FROM public.project_members pm
    JOIN public.users u
      ON u.id = pm.user_id
    JOIN public.projects p
      ON p.id = pm.project_id
   WHERE pm.user_id = public.actor_id()
     AND NOT u.disabled
     AND p.deleted_at IS NULL
     AND CASE minimum
       WHEN 'owner' THEN pm.role = 'owner'
       WHEN 'operator' THEN pm.role IN ('owner', 'operator')
       ELSE pm.role IN ('owner', 'operator', 'viewer')
     END;
$$;
REVOKE ALL ON FUNCTION public.active_member_project_ids(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.active_member_project_ids(text) TO localqa_app;

-- Non-recursive helper for run_deletions.deletion_write: checks owner access
-- first (preventing cross-tenant/non-owner run existence or status disclosure)
-- and verifies the target run is terminal and not yet deleted with RLS off,
-- breaking the run_deletions -> runs -> run_deletions policy recursion cycle.
CREATE OR REPLACE FUNCTION public.can_delete_run(pid uuid, rid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
  SELECT CASE
    WHEN public.can_project(pid, 'owner') THEN
      EXISTS (
        SELECT 1
          FROM public.runs r
         WHERE r.project_id = pid
           AND r.id = rid
           AND r.status IN ('completed', 'cancelled', 'failed')
           AND NOT EXISTS (
             SELECT 1
               FROM public.run_deletions d
              WHERE d.project_id = pid
                AND d.run_id = rid
           )
      )
    ELSE false
  END;
$$;
REVOKE ALL ON FUNCTION public.can_delete_run(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_delete_run(uuid, uuid) TO localqa_app;

-- =============================================================================
-- B. Layer A (A-CASE-SQL): rewrite localqa_app RLS policies to use single-CASE
--    InitPlan predicates and inline NOT EXISTS against public.run_deletions so
--    PostgreSQL 18 can choose Index-Only Scan or Hashed SubPlan without per-row
--    plpgsql/SPI invocations. worker_scope policies remain completely untouched.
-- =============================================================================

-- 1. runs (run column: id)
ALTER POLICY member_read ON public.runs
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = runs.project_id
         AND d.run_id = runs.id
    )
  );

-- 2. Standard 19 run-scoped tables (policy: member_read, run column: run_id)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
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
    'model_requests'
  ] LOOP
    EXECUTE format(
      $policy$
        ALTER POLICY member_read ON public.%1$I
          USING (
            (CASE
              WHEN (SELECT public.is_admin())
                THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
              ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
            END)
            AND NOT EXISTS (
              SELECT 1
                FROM public.run_deletions d
               WHERE d.project_id = %1$I.project_id
                 AND d.run_id = %1$I.run_id
            )
          )
      $policy$,
      t
    );
  END LOOP;
END $$;

-- 3. action_intents: preserve private auth intent restriction (admin-only when
--    auth_session_id IS NOT NULL) alongside soft-deleted project & run hiding.
ALTER POLICY member_read ON public.action_intents
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
    AND ((SELECT public.is_admin()) OR auth_session_id IS NULL)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = action_intents.project_id
         AND d.run_id = action_intents.run_id
    )
  );

-- 4. schedule_occurrences: NULL-safe run_deletions check so rows with
--    run_id IS NULL stay visible to project members and admins.
ALTER POLICY member_read ON public.schedule_occurrences
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
    AND (
      run_id IS NULL
      OR NOT EXISTS (
        SELECT 1
          FROM public.run_deletions d
         WHERE d.project_id = schedule_occurrences.project_id
           AND d.run_id = schedule_occurrences.run_id
      )
    )
  );

-- 5. run_sessions: rewrite member_read and 029 session_update (keeping 026
--    admin_write, 029 session_insert, and 026 worker_scope untouched).
ALTER POLICY member_read ON public.run_sessions
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = run_sessions.project_id
         AND d.run_id = run_sessions.run_id
    )
  );

ALTER POLICY session_update ON public.run_sessions
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('operator'))::uuid[])
    END)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = run_sessions.project_id
         AND d.run_id = run_sessions.run_id
    )
  )
  WITH CHECK (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('operator'))::uuid[])
    END)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = run_sessions.project_id
         AND d.run_id = run_sessions.run_id
    )
  );

-- 6. notification_deliveries: preserve 041 viewer read and operator insert/update
--    semantics (including update USING without run_visible and WITH CHECK with it).
ALTER POLICY notification_deliveries_read ON public.notification_deliveries
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = notification_deliveries.project_id
         AND d.run_id = notification_deliveries.run_id
    )
  );

ALTER POLICY notification_deliveries_insert ON public.notification_deliveries
  WITH CHECK (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('operator'))::uuid[])
    END)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = notification_deliveries.project_id
         AND d.run_id = notification_deliveries.run_id
    )
  );

ALTER POLICY notification_deliveries_update ON public.notification_deliveries
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('operator'))::uuid[])
    END)
  )
  WITH CHECK (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('operator'))::uuid[])
    END)
    AND NOT EXISTS (
      SELECT 1
        FROM public.run_deletions d
       WHERE d.project_id = notification_deliveries.project_id
         AND d.run_id = notification_deliveries.run_id
    )
  );

-- 7. Non-run_id hot tables: verdicts, verdict_invalidations (policy name from
--    004_hardening.sql is invalidation_read), and run_deletions (deletion_read).
ALTER POLICY member_read ON public.verdicts
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
  );

ALTER POLICY invalidation_read ON public.verdict_invalidations
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
  );

ALTER POLICY deletion_read ON public.run_deletions
  USING (
    (CASE
      WHEN (SELECT public.is_admin())
        THEN NOT (project_id = ANY((SELECT public.deleted_project_ids())::uuid[]))
      ELSE project_id = ANY((SELECT public.active_member_project_ids('viewer'))::uuid[])
    END)
  );

-- Break RLS recursion (run_deletions.deletion_write -> runs.member_read ->
-- run_deletions) by checking terminal run eligibility inside SECURITY DEFINER
-- public.can_delete_run() with row_security=off.
ALTER POLICY deletion_write ON public.run_deletions
  WITH CHECK (
    public.can_project(project_id, 'owner')
    AND deleted_by = public.actor_id()
    AND public.can_delete_run(project_id, run_id)
  );

-- =============================================================================
-- C. Layer B: SECURITY DEFINER run-scoped query functions (single-entry
--    visibility gate with zero per-row RLS and 1/0 run_deletions probes).
-- =============================================================================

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
       AND (
         public.worker_project(pid)
         OR (public.can_project(pid, 'viewer') AND public.run_visible(pid, r.id))
       )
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

CREATE OR REPLACE FUNCTION public.run_final_valid_verdicts(
  pid uuid,
  rid uuid,
  cids uuid[] DEFAULT NULL
)
RETURNS TABLE(
  id uuid,
  project_id uuid,
  run_id uuid,
  case_id uuid,
  attempt_id uuid,
  document jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
SET plan_cache_mode TO force_custom_plan
AS $$
  WITH visible AS MATERIALIZED (
    SELECT r.project_id, r.id AS run_id
      FROM public.runs r
     WHERE r.project_id = pid
       AND r.id = rid
       AND (
         public.worker_project(pid)
         OR (public.can_project(pid, 'viewer') AND public.run_visible(pid, r.id))
       )
  )
  SELECT v.id,
         c.project_id,
         c.run_id,
         c.id AS case_id,
         v.attempt_id,
         v.document
    FROM visible
    JOIN public.run_cases c
      ON c.project_id = visible.project_id
     AND c.run_id = visible.run_id
    JOIN LATERAL (
      SELECT verdict.id,
             verdict.attempt_id,
             verdict.document
        FROM (
          SELECT a.id AS attempt_id
            FROM public.case_attempts a
            JOIN public.jobs j
              ON j.project_id = a.project_id
             AND j.id = a.task_id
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
   WHERE cids IS NULL OR c.id = ANY(cids)
   ORDER BY c.id
$$;
REVOKE ALL ON FUNCTION public.run_final_valid_verdicts(uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_final_valid_verdicts(uuid, uuid, uuid[])
  TO localqa_app, localqa_worker;

COMMENT ON FUNCTION public.run_final_valid_verdicts(uuid, uuid, uuid[]) IS
  'Run-scoped latest non-reproducer valid verdicts with a single entry visibility gate (1/0 run_deletions probes).';

CREATE OR REPLACE FUNCTION public.run_case_records(
  pid uuid,
  rid uuid,
  cids uuid[] DEFAULT NULL
)
RETURNS TABLE(
  id uuid,
  project_id uuid,
  run_id uuid,
  definition jsonb,
  verdict jsonb,
  outcome text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
SET plan_cache_mode TO force_custom_plan
AS $$
  WITH visible AS MATERIALIZED (
    SELECT r.project_id, r.id AS run_id
      FROM public.runs r
     WHERE r.project_id = pid
       AND r.id = rid
       AND (
         public.worker_project(pid)
         OR (public.can_project(pid, 'viewer') AND public.run_visible(pid, r.id))
       )
  )
  SELECT c.id,
         c.project_id,
         c.run_id,
         c.document AS definition,
         v.document AS verdict,
         COALESCE(
           v.document->>'status',
           CASE
             WHEN att.has_attempt THEN 'inconclusive'
             ELSE 'not_run'
           END
         ) AS outcome
    FROM visible
    JOIN public.run_cases c
      ON c.project_id = visible.project_id
     AND c.run_id = visible.run_id
    LEFT JOIN LATERAL (
      SELECT verdict.document
        FROM (
          SELECT a.id AS attempt_id
            FROM public.case_attempts a
            JOIN public.jobs j
              ON j.project_id = a.project_id
             AND j.id = a.task_id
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
    LEFT JOIN LATERAL (
      SELECT true AS has_attempt
        FROM public.case_attempts ca
       WHERE v.document IS NULL
         AND ca.project_id = pid
         AND ca.run_id = rid
         AND ca.case_id = c.id
         AND ca.status IN ('running', 'completed', 'interrupted', 'cancelled')
       LIMIT 1
    ) att ON v.document IS NULL
   WHERE cids IS NULL OR c.id = ANY(cids)
   ORDER BY c.id
$$;
REVOKE ALL ON FUNCTION public.run_case_records(uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_case_records(uuid, uuid, uuid[])
  TO localqa_app, localqa_worker;

COMMENT ON FUNCTION public.run_case_records(uuid, uuid, uuid[]) IS
  'Run-scoped case definitions, latest valid verdicts, and outcomes with a single entry visibility gate (1/0 run_deletions probes).';

-- =============================================================================
-- D. P31 missing hot-path indexes (idempotent, transactional DDL).
-- =============================================================================

CREATE INDEX IF NOT EXISTS auth_success_gates_session
  ON public.auth_success_gates(auth_session_id);

CREATE INDEX IF NOT EXISTS model_requests_project_run_request
  ON public.model_requests(project_id, run_id, request_id);

CREATE INDEX IF NOT EXISTS model_requests_project_reservation
  ON public.model_requests(project_id, reservation_id);

CREATE INDEX IF NOT EXISTS input_requests_run_pending
  ON public.input_requests(run_id, id)
  WHERE document->>'status' = 'pending';

CREATE INDEX IF NOT EXISTS input_requests_project_pending
  ON public.input_requests(project_id, run_id)
  WHERE document->>'status' = 'pending';

CREATE INDEX IF NOT EXISTS budget_reservations_reserved_task
  ON public.budget_reservations(project_id, task_id)
  WHERE status = 'reserved';

CREATE INDEX IF NOT EXISTS reproductions_project_run
  ON public.reproductions(project_id, run_id, id);
