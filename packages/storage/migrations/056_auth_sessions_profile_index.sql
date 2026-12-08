-- The sign-in admission (auth-execution.ts) reads the most recent finished
-- sign-in of an auth profile version to decide whether up to 3 parallel
-- sign-ins are allowed. Keep that lookup an index scan as sessions accumulate.
CREATE INDEX IF NOT EXISTS auth_sessions_profile_version_ended
  ON auth_execution_sessions (project_id, auth_profile_id, auth_profile_version, ended_at DESC, id DESC);
