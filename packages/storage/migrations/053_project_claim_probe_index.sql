-- Project-scoped advisory claim probes filter queued work by project and due time.
-- Keep the hot partial index small by excluding every non-queued task state.
CREATE INDEX jobs_claim_probe_project
  ON jobs(project_id, available_at, run_id, id)
  WHERE status = 'queued';
