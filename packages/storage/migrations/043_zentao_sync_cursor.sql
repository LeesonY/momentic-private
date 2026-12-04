-- 043_zentao_sync_cursor.sql
-- Where the ZenTao status sync resumes. Kept apart from findings: a finding
-- row can only change with a new version (version_guard), so writing the
-- cursor into each finding failed every sync that met an unchanged bug and
-- would also have invalidated open review forms.
CREATE TABLE zentao_sync_cursor (
  project_id uuid NOT NULL,
  finding_id uuid NOT NULL,
  synced_at timestamptz NOT NULL,
  PRIMARY KEY(project_id, finding_id),
  FOREIGN KEY(project_id, finding_id) REFERENCES findings(project_id, id) ON DELETE CASCADE
);
ALTER TABLE zentao_sync_cursor ENABLE ROW LEVEL SECURITY;
ALTER TABLE zentao_sync_cursor FORCE ROW LEVEL SECURITY;
CREATE POLICY zentao_sync_cursor_read ON zentao_sync_cursor
  FOR SELECT TO localqa_app USING(can_project(project_id));
CREATE POLICY zentao_sync_cursor_write ON zentao_sync_cursor
  FOR ALL TO localqa_app USING(can_project(project_id,'operator'))
  WITH CHECK(can_project(project_id,'operator'));
GRANT SELECT,INSERT,UPDATE,DELETE ON zentao_sync_cursor TO localqa_app;
