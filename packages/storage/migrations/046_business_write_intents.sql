-- Assigned by the action grant from the authorized browser observation.
-- NULL deliberately includes all older intents; no inference or backfill.
ALTER TABLE action_intents ADD COLUMN business_write_kind text CHECK (
  business_write_kind IS NULL OR (
    business_write_kind IN ('submit','save','create','delete','confirm','send','update')
    AND auth_session_id IS NULL
    AND COALESCE(tool_call->>'name' IN ('click','press'), false)
  )
);

CREATE INDEX action_intents_unconfirmed_business_writes
  ON action_intents(project_id,run_id,task_id)
  WHERE business_write_kind IS NOT NULL AND outcome IN ('pending','unknown');
