-- 057_auth_state_epoch_uniqueness.sql
-- Preserve revoked run-auth-state rows as immutable epoch history while allowing
-- a fresh capture after an explicitly invalidated epoch.
ALTER TABLE run_auth_states
  DROP CONSTRAINT run_auth_states_project_id_run_id_key,
  ADD CONSTRAINT run_auth_states_project_run_epoch_key
    UNIQUE (project_id, run_id, auth_epoch);
