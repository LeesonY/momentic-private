-- Durable model-profile circuit breaker shared by every worker/API process of
-- one stack. It opens after consecutive provider outages (HTTP 5xx or a failed
-- connection) and admits one half-open probe after the cooldown, so queued
-- runs wait instead of burning their retries.
CREATE TABLE model_profile_circuit_breakers (
  profile_id uuid PRIMARY KEY REFERENCES model_profiles(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'closed' CHECK (state IN ('closed', 'open', 'half_open')),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  trip_count integer NOT NULL DEFAULT 0 CHECK (trip_count >= 0),
  opened_at timestamptz,
  cooldown_until timestamptz,
  probe_task_id uuid,
  probe_lease_until timestamptz,
  last_error_code text,
  last_http_status integer,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX model_profile_circuit_breakers_state_cooldown
  ON model_profile_circuit_breakers(state, cooldown_until);

-- The claim gate reads this table for every candidate job. (SELECT is_admin())
-- is an InitPlan evaluated once per statement instead of once per row.
ALTER TABLE model_profile_circuit_breakers ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_profile_circuit_breakers FORCE ROW LEVEL SECURITY;
CREATE POLICY model_profile_circuit_breakers_read
  ON model_profile_circuit_breakers FOR SELECT TO localqa_app
  USING ((SELECT is_admin()) OR can_model(profile_id));
CREATE POLICY model_profile_circuit_breakers_insert
  ON model_profile_circuit_breakers FOR INSERT TO localqa_app
  WITH CHECK ((SELECT is_admin()));
CREATE POLICY model_profile_circuit_breakers_update
  ON model_profile_circuit_breakers FOR UPDATE TO localqa_app
  USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY model_profile_circuit_breakers_delete
  ON model_profile_circuit_breakers FOR DELETE TO localqa_app
  USING ((SELECT is_admin()));
GRANT SELECT, INSERT, UPDATE, DELETE ON model_profile_circuit_breakers TO localqa_app;

-- Run-level provider-outage wait. waited_seconds holds closed waits;
-- waiting_since/exhausted_at describe the current one (exhausted_at is when
-- the run's remaining allowance runs out). A run that has used it up is no
-- longer held by an open breaker and takes the ordinary failure path.
CREATE TABLE run_model_outage_waits (
  project_id uuid NOT NULL,
  run_id uuid PRIMARY KEY,
  profile_id uuid,
  waiting_since timestamptz,
  exhausted_at timestamptz,
  waited_seconds integer NOT NULL DEFAULT 0 CHECK (waited_seconds >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, id) ON DELETE CASCADE,
  CHECK ((waiting_since IS NULL) = (exhausted_at IS NULL)),
  CHECK (waiting_since IS NULL OR profile_id IS NOT NULL)
);

CREATE INDEX run_model_outage_waits_waiting_profile
  ON run_model_outage_waits(profile_id) WHERE waiting_since IS NOT NULL;

ALTER TABLE run_model_outage_waits ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_model_outage_waits FORCE ROW LEVEL SECURITY;
CREATE POLICY run_model_outage_waits_read
  ON run_model_outage_waits FOR SELECT TO localqa_app
  USING ((SELECT is_admin()) OR can_project(project_id));
CREATE POLICY run_model_outage_waits_insert
  ON run_model_outage_waits FOR INSERT TO localqa_app
  WITH CHECK ((SELECT is_admin()));
CREATE POLICY run_model_outage_waits_update
  ON run_model_outage_waits FOR UPDATE TO localqa_app
  USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY run_model_outage_waits_delete
  ON run_model_outage_waits FOR DELETE TO localqa_app
  USING ((SELECT is_admin()));
GRANT SELECT, INSERT, UPDATE, DELETE ON run_model_outage_waits TO localqa_app;
