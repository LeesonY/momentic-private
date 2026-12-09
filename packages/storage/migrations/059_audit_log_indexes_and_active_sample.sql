-- 059_audit_log_indexes_and_active_sample.sql
-- Migration runner wraps each .sql file in BEGIN ... COMMIT
-- (packages/storage/src/database.ts), so CREATE INDEX CONCURRENTLY cannot be
-- used here (PostgreSQL SQLSTATE 25001). Historical audit_log rows are
-- intentionally left untouched (immutable trigger in 002_invariants.sql).

-- Covers hot per-run audit_log lookups (legacy active.sample fallback,
-- reproduction.grace, reproduction.scheduling).
CREATE INDEX IF NOT EXISTS audit_log_project_object_action_created
  ON audit_log (project_id, object_id, action, created_at DESC, id DESC);

-- Covers Coordinator.tick() stale-step discovery and reconciliation joins
-- without full scans of action_intents or steps.
CREATE INDEX IF NOT EXISTS action_intents_unknown_outcome
  ON action_intents (project_id, run_id, task_id, id)
  WHERE outcome = 'unknown';

CREATE INDEX IF NOT EXISTS steps_running_by_run
  ON steps (project_id, run_id, task_id, action_id)
  WHERE document->>'status' = 'running';

-- Store each run's active-time sampling state as a single mutable jsonb column
-- on run_budgets (1:1 with runs, existing forced RLS & grants) instead of
-- appending an active.sample row to audit_log on every heartbeat/tick.
ALTER TABLE run_budgets
  ADD COLUMN IF NOT EXISTS active_sample jsonb;
