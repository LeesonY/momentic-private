-- Terminal updated_at is the finish time. runs_project_created cannot bound
-- the six-hour finish window or satisfy the latest-first lookup.
CREATE INDEX runs_project_finished ON public.runs(project_id, updated_at DESC, id DESC)
  WHERE status IN ('completed','failed','cancelled');
