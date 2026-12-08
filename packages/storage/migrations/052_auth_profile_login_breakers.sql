-- 052_auth_profile_login_breakers.sql
-- Persist an invalid-credential breaker for one immutable auth-profile version.
-- Fresh login attempts fail directly with a clear reason; claimTask does not
-- wait on this table, so run_waiting remains aligned with its claim predicates.
-- Updating the profile creates a new version and automatically clears the
-- effective breaker without deleting its historical audit row.
CREATE TABLE auth_profile_login_breakers (
  project_id uuid NOT NULL,
  auth_profile_id uuid NOT NULL,
  auth_profile_version integer NOT NULL CHECK (auth_profile_version > 0),
  reason_code text NOT NULL CHECK (reason_code = 'invalid_credentials'),
  source_session_id uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, auth_profile_id, auth_profile_version),
  FOREIGN KEY (project_id, auth_profile_id, auth_profile_version)
    REFERENCES auth_profile_versions(project_id, auth_profile_id, version)
);

ALTER TABLE auth_profile_login_breakers ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_profile_login_breakers FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_profile_login_breakers_admin_read
  ON auth_profile_login_breakers FOR SELECT TO localqa_app USING (is_admin());
CREATE POLICY auth_profile_login_breakers_admin_insert
  ON auth_profile_login_breakers FOR INSERT TO localqa_app WITH CHECK (is_admin());
GRANT SELECT, INSERT ON auth_profile_login_breakers TO localqa_app;
