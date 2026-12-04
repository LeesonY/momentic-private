-- 041_zentao_submissions.sql
-- A ZenTao bug is created outside our transaction. Claim the finding first
-- (one row per finding), record the bug number as soon as ZenTao returns it,
-- and link the finding last: a retry after a lost link reconnects to the bug
-- already created instead of filing a duplicate, across API processes too.
CREATE TABLE zentao_submissions (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  finding_id uuid NOT NULL,
  status text NOT NULL CHECK(status IN ('creating','created')),
  bug_id text CHECK(bug_id ~ '^[1-9][0-9]{0,15}$'),
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project_id, finding_id),
  CHECK((status = 'created') = (bug_id IS NOT NULL))
);
ALTER TABLE zentao_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE zentao_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY zentao_submissions_read ON zentao_submissions
  FOR SELECT TO localqa_app USING(can_project(project_id,'operator'));
CREATE POLICY zentao_submissions_write ON zentao_submissions
  FOR ALL TO localqa_app USING(can_project(project_id,'operator'))
  WITH CHECK(can_project(project_id,'operator'));
GRANT SELECT,INSERT,UPDATE,DELETE ON zentao_submissions TO localqa_app;

-- Reminders belong to a run of the project and follow its visibility.
ALTER TABLE notification_deliveries
  ADD FOREIGN KEY(project_id, run_id) REFERENCES runs(project_id, id);
DROP POLICY notification_deliveries_read ON notification_deliveries;
DROP POLICY notification_deliveries_insert ON notification_deliveries;
DROP POLICY notification_deliveries_update ON notification_deliveries;
CREATE POLICY notification_deliveries_read ON notification_deliveries
  FOR SELECT TO localqa_app USING(can_project(project_id) AND run_visible(project_id, run_id));
CREATE POLICY notification_deliveries_insert ON notification_deliveries
  FOR INSERT TO localqa_app
  WITH CHECK(can_project(project_id,'operator') AND run_visible(project_id, run_id));
CREATE POLICY notification_deliveries_update ON notification_deliveries
  FOR UPDATE TO localqa_app USING(can_project(project_id,'operator'))
  WITH CHECK(can_project(project_id,'operator') AND run_visible(project_id, run_id));
