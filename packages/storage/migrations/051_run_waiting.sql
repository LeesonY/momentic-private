-- 051_run_waiting.sql
-- Batch waiting-state projection for active runs (GET /runs, GET /runs/:id and
-- the run creation routes). Like 044_run_stats.sql, project membership and run
-- deletion visibility are checked once for the batch instead of re-running the
-- plpgsql row policies on every joined row (b3d709a). Global/project slot
-- occupancy, model circuit-breaker cooldowns and exclusive sign-in contention
-- are reduced to reason codes and timestamps: no other project's ids, counts,
-- URLs or secrets leave the function.
--
-- Every reason mirrors a gate claimTask/Coordinator.claim (leases.ts,
-- core.ts) actually applies, so a run is never shown waiting for something the
-- scheduler would not wait for. auth_profile_run_locks are deliberately not a
-- reason: claim does not consult them (a busy lock fails the sign-in instead).
--
-- plan_cache_mode: a SQL function body is plan-cached per session. From the
-- sixth call on a pooled connection PostgreSQL may switch to a generic plan
-- that estimates rids as one row and re-evaluates every run's projection once
-- per visible run (quadratic: 50 active runs took 1.5-1.9 s instead of ~60 ms).
-- Custom plans see the real array; the MATERIALIZED CTEs additionally keep the
-- per-run projection and the slot counts evaluated exactly once.

CREATE INDEX budget_reservations_active_concurrency
  ON budget_reservations(project_id, run_id, task_id)
  WHERE kind = 'concurrency' AND status = 'reserved';

CREATE FUNCTION run_waiting(
  pid uuid,
  rids uuid[],
  platform_slots integer DEFAULT 4,
  project_slots integer DEFAULT 4,
  control_slots integer DEFAULT 4
)
RETURNS TABLE(
  run_id uuid,
  reason text,
  subreason text,
  since timestamptz,
  waited_ms bigint,
  cooldown_until timestamptz,
  available_at timestamptz,
  max_wait_ms bigint,
  deadline_at timestamptz,
  model_outage_active boolean
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
SET plan_cache_mode TO force_custom_plan
AS $$
  WITH now_ts AS (
    SELECT clock_timestamp() AS ts
  ),
  authz AS (
    SELECT public.can_project(pid, 'viewer') AS allowed
  ),
  breaker_flag AS (
    SELECT EXISTS (
      SELECT 1
      FROM public.model_profile_circuit_breakers
      WHERE state <> 'closed'
    ) AS any_open
  ),
  visible AS (
    SELECT
      r.id,
      r.project_id,
      r.status,
      r.phase,
      r.termination_reason,
      r.execution_mode,
      r.auth_profile_id,
      r.effective_config,
      r.created_at,
      r.updated_at
    FROM public.runs r
    CROSS JOIN authz
    WHERE authz.allowed
      AND r.project_id = pid
      -- One page at most; the API never asks for more than 100 runs.
      AND r.id = ANY(rids[1:200])
      AND NOT EXISTS (
        SELECT 1
        FROM public.run_deletions d
        WHERE d.project_id = r.project_id
          AND d.run_id = r.id
      )
  ),
  -- The same counts Coordinator.claim admits against (core.ts claim()).
  slot_counts AS MATERIALIZED (
    SELECT
      count(*) FILTER (WHERE j.role NOT IN ('coordinator', 'finalizer'))::integer AS global_browser,
      count(*) FILTER (WHERE j.role NOT IN ('coordinator', 'finalizer') AND b.project_id = pid)::integer AS project_browser,
      count(*) FILTER (WHERE j.role IN ('coordinator', 'finalizer'))::integer AS global_control
    FROM public.budget_reservations b
    JOIN public.jobs j
      ON j.project_id = b.project_id
     AND j.run_id = b.run_id
     AND j.id = b.task_id
    WHERE EXISTS (
      SELECT 1
      FROM visible v
      WHERE v.status IN ('queued', 'running')
        AND v.termination_reason IS NULL
    )
      AND b.kind = 'concurrency'
      AND b.status = 'reserved'
      AND j.status = 'running'
  ),
  active_eval AS MATERIALIZED (
    SELECT
      v.id AS run_id,
      v.status,
      v.phase,
      v.auth_profile_id,
      v.created_at,
      v.updated_at,
      now_ts.ts AS now_at,
      s.document AS session_doc,
      COALESCE(bb.has_active_breaker, false) AS model_outage_active,
      COALESCE(bb.has_half_open_probe, false) AS bound_half_open,
      bb.cooldown_until AS bound_cooldown_until,
      w.waiting_since AS outage_waiting_since,
      w.exhausted_at AS outage_exhausted_at,
      COALESCE(w.waited_seconds, 0) AS outage_waited_seconds,
      COALESCE(
        w.waited_seconds >= 3600
        OR (w.waiting_since IS NOT NULL AND w.exhausted_at <= now_ts.ts),
        false
      ) AS outage_spent,
      (w.waiting_since IS NOT NULL AND wb.profile_id IS NOT NULL) AS outage_row_active,
      (
        wb.profile_id IS NOT NULL
        AND (wb.cooldown_until IS NULL OR wb.cooldown_until <= now_ts.ts)
        AND wb.probe_lease_until IS NOT NULL
        AND wb.probe_lease_until > now_ts.ts
      ) AS outage_row_half_open,
      -- Only a cooldown still running is shown; an expired one means the
      -- breaker waits for its half-open probe.
      CASE
        WHEN wb.cooldown_until IS NOT NULL AND wb.cooldown_until > now_ts.ts THEN wb.cooldown_until
        ELSE NULL::timestamptz
      END AS outage_row_cooldown_until,
      js.running_count,
      js.ready_control_since,
      js.ready_browser_since,
      js.ready_model_since,
      js.future_queued_at,
      js.last_failure_at,
      js.has_queued_model_held,
      js.exclusive_ready_since,
      js.non_exclusive_ready_count,
      js.finalizer_write_deadline_ms,
      -- claimTask's exclusive-account queue: the account is exclusive_run and
      -- another smoke session runs a self-signing task on it right now.
      CASE
        WHEN v.auth_profile_id IS NULL OR v.execution_mode <> 'smoke' OR s.document IS NULL THEN false
        ELSE COALESCE((
          SELECT av.document->>'sharingPolicy'
          FROM public.auth_profiles ap
          JOIN public.auth_profile_versions av
            ON av.project_id = ap.project_id
           AND av.auth_profile_id = ap.id
           AND av.version = ap.version
          WHERE ap.project_id = v.project_id
            AND ap.id = v.auth_profile_id
            AND ap.deleted_at IS NULL
            AND NOT ap.revoked
        ) = 'exclusive_run', false)
        AND EXISTS (
          SELECT 1
          FROM public.jobs oj
          JOIN public.runs orun
            ON orun.project_id = oj.project_id
           AND orun.id = oj.run_id
          WHERE oj.status = 'running'
            AND oj.project_id = v.project_id
            AND oj.run_id <> v.id
            AND orun.execution_mode = 'smoke'
            AND orun.auth_profile_id = v.auth_profile_id
            AND (
              (
                oj.role IN ('executor', 'reproducer')
                AND oj.document->>'summary' IN ('execute', 'reproduce')
                AND COALESCE((
                  SELECT oc.document->>'requiresLogin'
                  FROM public.run_cases oc
                  WHERE oc.project_id = oj.project_id
                    AND oc.run_id = oj.run_id
                    AND oc.id = oj.case_id
                ), 'true') <> 'false'
              )
              OR (
                oj.role = 'explorer'
                AND oj.document->>'summary' = 'explore'
                AND COALESCE(oj.result->>'signedOut', 'false') <> 'true'
              )
            )
            AND EXISTS (
              SELECT 1
              FROM public.run_sessions os
              WHERE os.project_id = orun.project_id
                AND os.run_id = orun.id
            )
        )
      END AS exclusive_account_busy
    FROM visible v
    CROSS JOIN now_ts
    CROSS JOIN breaker_flag
    LEFT JOIN public.run_sessions s
      ON s.project_id = v.project_id
     AND s.run_id = v.id
    LEFT JOIN public.run_model_outage_waits w
      ON breaker_flag.any_open
     AND w.run_id = v.id
     AND w.project_id = v.project_id
    LEFT JOIN public.model_profile_circuit_breakers wb
      ON breaker_flag.any_open
     AND wb.profile_id = w.profile_id
     AND wb.state <> 'closed'
    LEFT JOIN LATERAL (
      SELECT
        bool_or(
          (mb.cooldown_until IS NOT NULL AND mb.cooldown_until > now_ts.ts)
          OR (mb.state = 'open' AND mb.cooldown_until IS NULL)
          OR (mb.probe_lease_until IS NOT NULL AND mb.probe_lease_until > now_ts.ts)
        ) AS has_active_breaker,
        bool_or(
          (mb.cooldown_until IS NULL OR mb.cooldown_until <= now_ts.ts)
          AND mb.probe_lease_until IS NOT NULL
          AND mb.probe_lease_until > now_ts.ts
        ) AS has_half_open_probe,
        max(
          CASE
            WHEN mb.cooldown_until IS NOT NULL AND mb.cooldown_until > now_ts.ts THEN mb.cooldown_until
            ELSE NULL::timestamptz
          END
        ) AS cooldown_until
      FROM (
        SELECT DISTINCT cand.pid_text::uuid AS profile_id
        FROM (
          SELECT b.profile_id::text AS pid_text
          FROM public.run_model_bindings b
          WHERE b.run_id = v.id
            AND b.project_id = v.project_id
          UNION
          SELECT m.val->>'profileId' AS pid_text
          FROM jsonb_each(COALESCE(v.effective_config->'models', '{}'::jsonb)) AS m(role, val)
          WHERE (m.val->>'profileId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        ) cand
      ) profs
      JOIN public.model_profile_circuit_breakers mb
        ON mb.profile_id = profs.profile_id
       AND mb.state <> 'closed'
    ) bb ON breaker_flag.any_open
    LEFT JOIN LATERAL (
      WITH run_jobs AS (
        SELECT
          j.id,
          j.project_id,
          j.run_id,
          j.case_id,
          j.role,
          j.status,
          j.document,
          j.result,
          j.available_at,
          j.finished_at
        FROM public.jobs j
        WHERE j.project_id = v.project_id
          AND j.run_id = v.id
      ),
      prio AS (
        SELECT EXISTS (
          SELECT 1
          FROM run_jobs rj
          WHERE rj.status = 'queued'
            AND rj.available_at <= now_ts.ts
            AND rj.role = 'reproducer'
            AND rj.document->>'summary' = 'reproduce'
        ) AS has_ready_reproducer
      ),
      classified AS (
        SELECT
          rj.*,
          (
            rj.status = 'queued'
            AND rj.available_at <= now_ts.ts
            AND (rj.role NOT IN ('executor', 'explorer') OR NOT prio.has_ready_reproducer)
          ) AS locally_ready,
          -- The task classes claimTask serializes on an exclusive account.
          (
            v.execution_mode = 'smoke'
            AND s.document IS NOT NULL
            AND v.auth_profile_id IS NOT NULL
            AND (
              (
                rj.role IN ('executor', 'reproducer')
                AND rj.document->>'summary' IN ('execute', 'reproduce')
                AND COALESCE((
                  SELECT c.document->>'requiresLogin'
                  FROM public.run_cases c
                  WHERE c.project_id = rj.project_id
                    AND c.run_id = rj.run_id
                    AND c.id = rj.case_id
                ), 'true') <> 'false'
              )
              OR (
                rj.role = 'explorer'
                AND rj.document->>'summary' = 'explore'
                AND COALESCE(rj.result->>'signedOut', 'false') <> 'true'
              )
            )
          ) AS exclusive_class
        FROM run_jobs rj
        CROSS JOIN prio
      )
      SELECT
        count(*) FILTER (WHERE c.status = 'running')::integer AS running_count,
        min(c.available_at) FILTER (
          WHERE c.locally_ready AND c.role IN ('coordinator', 'finalizer')
        ) AS ready_control_since,
        min(c.available_at) FILTER (
          WHERE c.locally_ready AND c.role NOT IN ('coordinator', 'finalizer')
        ) AS ready_browser_since,
        min(c.available_at) FILTER (
          WHERE c.status = 'queued'
            AND c.available_at <= now_ts.ts
            AND COALESCE(c.document->>'summary', '') NOT IN ('preflight', 'recover')
        ) AS ready_model_since,
        min(c.available_at) FILTER (
          WHERE c.status = 'queued' AND c.available_at > now_ts.ts
        ) AS future_queued_at,
        max(c.finished_at) FILTER (
          WHERE c.status IN ('failed', 'interrupted')
        ) AS last_failure_at,
        COALESCE(bool_or(
          breaker_flag.any_open
          AND c.status = 'queued'
          AND COALESCE(c.document->>'summary', '') NOT IN ('preflight', 'recover')
          AND EXISTS (
            SELECT 1
            FROM public.model_profile_circuit_breakers mb
            WHERE mb.state <> 'closed'
              AND (
                mb.profile_id::text = (
                  CASE c.role
                    WHEN 'explorer' THEN v.effective_config->'models'->'explorer'->>'profileId'
                    WHEN 'executor' THEN v.effective_config->'models'->'executor'->>'profileId'
                    WHEN 'reproducer' THEN v.effective_config->'models'->'reproducer'->>'profileId'
                    ELSE v.effective_config->'models'->'coordinator'->>'profileId'
                  END
                )
                OR (
                  c.role IN ('executor', 'reproducer')
                  AND c.result ? 'modelOutageWait'
                  AND mb.profile_id::text = (v.effective_config->'models'->'assertion'->>'profileId')
                )
              )
              AND (
                (mb.cooldown_until IS NOT NULL AND mb.cooldown_until > now_ts.ts)
                OR (
                  mb.probe_lease_until IS NOT NULL
                  AND mb.probe_lease_until > now_ts.ts
                  AND mb.probe_task_id IS DISTINCT FROM c.id
                )
              )
          )
        ), false) AS has_queued_model_held,
        min(c.available_at) FILTER (
          WHERE c.locally_ready AND c.exclusive_class
        ) AS exclusive_ready_since,
        count(*) FILTER (
          WHERE c.locally_ready AND NOT c.exclusive_class
        )::integer AS non_exclusive_ready_count,
        max((c.result->'finalizerWriteWait'->>'deadlineMs')::double precision) FILTER (
          WHERE c.status = 'waiting'
            AND c.role = 'finalizer'
            AND c.result ? 'finalizerWriteWait'
        ) AS finalizer_write_deadline_ms
      FROM classified c
    ) js ON true
    WHERE v.status IN ('queued', 'running')
      AND v.termination_reason IS NULL
  ),
  decided AS MATERIALIZED (
    SELECT
      ae.run_id,
      ae.model_outage_active,
      ae.now_at,
      CASE
        WHEN ae.running_count > 0 THEN NULL::text
        -- 1. Model circuit breaker outage wait (60-minute cap)
        WHEN NOT ae.outage_spent
          AND (
            ae.outage_row_active
            OR ae.has_queued_model_held
            OR (ae.status = 'queued' AND ae.phase = 'preflight' AND ae.model_outage_active)
          )
        THEN 'model_outage'
        -- 2. Transient retry backoff: nothing ready, a retry scheduled later
        WHEN ae.ready_control_since IS NULL
          AND ae.ready_browser_since IS NULL
          AND ae.future_queued_at IS NOT NULL
        THEN 'retry_backoff'
        -- 3. Platform control slots saturated
        WHEN ae.ready_control_since IS NOT NULL
          AND sc.global_control >= GREATEST(1, control_slots)
        THEN 'control_slots_full'
        -- 4. Project browser quota (platform not full) or an unsettled write hold
        WHEN (
          ae.ready_browser_since IS NOT NULL
          AND sc.global_browser < GREATEST(1, platform_slots)
          AND sc.project_browser >= GREATEST(1, project_slots)
        )
          OR (
            ae.ready_control_since IS NULL
            AND ae.ready_browser_since IS NULL
            AND (
              ae.finalizer_write_deadline_ms IS NOT NULL
              OR (
                ae.session_doc IS NOT NULL
                AND ae.session_doc ? 'writeWait'
                AND (
                  jsonb_array_length(COALESCE(ae.session_doc->'writeWait'->'findingIds', '[]'::jsonb)) +
                  jsonb_array_length(COALESCE(ae.session_doc->'writeWait'->'caseIds', '[]'::jsonb)) +
                  jsonb_array_length(COALESCE(ae.session_doc->'writeWait'->'reportCaseIds', '[]'::jsonb)) +
                  jsonb_array_length(COALESCE(ae.session_doc->'writeWait'->'reproductionFindingIds', '[]'::jsonb))
                ) > 0
              )
            )
          )
        THEN 'concurrency_reservation'
        -- 5. Platform browser slots saturated
        WHEN ae.ready_browser_since IS NOT NULL
          AND sc.global_browser >= GREATEST(1, platform_slots)
        THEN 'browser_slots_full'
        -- 6. Exclusive account busy: slots are free, yet every ready task is
        --    one claimTask holds back for another session's sign-in.
        WHEN ae.exclusive_account_busy
          AND ae.exclusive_ready_since IS NOT NULL
          AND ae.non_exclusive_ready_count = 0
        THEN 'exclusive_run'
        ELSE NULL::text
      END AS reason,
      ae.outage_row_half_open OR ae.bound_half_open AS is_half_open,
      COALESCE(ae.outage_row_cooldown_until, ae.bound_cooldown_until) AS eff_cooldown_until,
      COALESCE(ae.outage_waiting_since, ae.ready_model_since, ae.created_at) AS eff_outage_since,
      ae.outage_waited_seconds,
      COALESCE(
        ae.outage_exhausted_at,
        COALESCE(ae.ready_model_since, ae.created_at)
          + (GREATEST(0, 3600 - ae.outage_waited_seconds) * interval '1 second')
      ) AS eff_outage_deadline,
      ae.exclusive_ready_since,
      ae.ready_control_since,
      ae.ready_browser_since,
      ae.future_queued_at,
      COALESCE(ae.last_failure_at, ae.updated_at, ae.created_at) AS eff_backoff_since,
      ae.finalizer_write_deadline_ms,
      CASE
        WHEN ae.finalizer_write_deadline_ms IS NOT NULL
          THEN to_timestamp(ae.finalizer_write_deadline_ms / 1000.0)
        WHEN ae.session_doc IS NOT NULL
          AND (ae.session_doc->'writeWait'->>'deadlineAt') IS NOT NULL
          THEN (ae.session_doc->'writeWait'->>'deadlineAt')::timestamptz
        ELSE NULL::timestamptz
      END AS eff_write_deadline,
      ae.updated_at
    FROM active_eval ae
    CROSS JOIN slot_counts sc
  ),
  shaped AS (
    SELECT
      d.*,
      CASE
        WHEN d.reason = 'concurrency_reservation'
          AND d.ready_control_since IS NULL
          AND d.ready_browser_since IS NULL
        THEN COALESCE(d.eff_write_deadline - interval '15 seconds', d.updated_at)
        WHEN d.reason = 'concurrency_reservation'
        THEN COALESCE(d.ready_browser_since, d.ready_control_since)
        ELSE NULL::timestamptz
      END AS reservation_since
    FROM decided d
  )
  SELECT
    v.id AS run_id,
    d.reason,
    CASE d.reason
      WHEN 'model_outage' THEN
        CASE
          WHEN d.is_half_open THEN 'half_open_probe'
          WHEN d.eff_cooldown_until IS NOT NULL THEN 'open_cooldown'
          ELSE 'awaiting_probe'
        END
      WHEN 'exclusive_run' THEN 'account_busy'
      WHEN 'retry_backoff' THEN 'transient_retry'
      WHEN 'control_slots_full' THEN 'platform_control_slots'
      WHEN 'concurrency_reservation' THEN
        CASE
          WHEN d.ready_control_since IS NULL AND d.ready_browser_since IS NULL THEN 'write_hold'
          ELSE 'project_slots'
        END
      WHEN 'browser_slots_full' THEN 'platform_browser_slots'
      ELSE NULL::text
    END AS subreason,
    CASE d.reason
      WHEN 'model_outage' THEN d.eff_outage_since
      WHEN 'exclusive_run' THEN d.exclusive_ready_since
      WHEN 'retry_backoff' THEN d.eff_backoff_since
      WHEN 'control_slots_full' THEN d.ready_control_since
      WHEN 'concurrency_reservation' THEN d.reservation_since
      WHEN 'browser_slots_full' THEN d.ready_browser_since
      ELSE NULL::timestamptz
    END AS since,
    CASE d.reason
      WHEN 'model_outage' THEN
        LEAST(
          3600000::bigint,
          (d.outage_waited_seconds::bigint * 1000) +
          GREATEST(
            0::bigint,
            floor(extract(epoch FROM (d.now_at - d.eff_outage_since)) * 1000)::bigint
          )
        )
      WHEN 'exclusive_run' THEN
        GREATEST(0::bigint, floor(extract(epoch FROM (d.now_at - d.exclusive_ready_since)) * 1000)::bigint)
      WHEN 'retry_backoff' THEN
        GREATEST(0::bigint, floor(extract(epoch FROM (d.now_at - d.eff_backoff_since)) * 1000)::bigint)
      WHEN 'control_slots_full' THEN
        GREATEST(0::bigint, floor(extract(epoch FROM (d.now_at - d.ready_control_since)) * 1000)::bigint)
      WHEN 'concurrency_reservation' THEN
        GREATEST(0::bigint, floor(extract(epoch FROM (d.now_at - d.reservation_since)) * 1000)::bigint)
      WHEN 'browser_slots_full' THEN
        GREATEST(0::bigint, floor(extract(epoch FROM (d.now_at - d.ready_browser_since)) * 1000)::bigint)
      ELSE 0::bigint
    END AS waited_ms,
    CASE
      WHEN d.reason = 'model_outage' THEN d.eff_cooldown_until
      ELSE NULL::timestamptz
    END AS cooldown_until,
    CASE d.reason
      WHEN 'model_outage' THEN COALESCE(d.future_queued_at, d.eff_cooldown_until)
      WHEN 'retry_backoff' THEN d.future_queued_at
      ELSE NULL::timestamptz
    END AS available_at,
    CASE d.reason
      WHEN 'model_outage' THEN 3600000::bigint
      WHEN 'concurrency_reservation' THEN
        CASE
          WHEN d.ready_control_since IS NULL AND d.ready_browser_since IS NULL THEN 15000::bigint
          ELSE NULL::bigint
        END
      ELSE NULL::bigint
    END AS max_wait_ms,
    CASE d.reason
      WHEN 'model_outage' THEN d.eff_outage_deadline
      WHEN 'concurrency_reservation' THEN
        CASE
          WHEN d.ready_control_since IS NULL AND d.ready_browser_since IS NULL THEN d.eff_write_deadline
          ELSE NULL::timestamptz
        END
      ELSE NULL::timestamptz
    END AS deadline_at,
    COALESCE(d.model_outage_active, false) AS model_outage_active
  FROM visible v
  LEFT JOIN shaped d ON d.run_id = v.id
$$;

REVOKE ALL ON FUNCTION run_waiting(uuid, uuid[], integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION run_waiting(uuid, uuid[], integer, integer, integer) TO localqa_app;
