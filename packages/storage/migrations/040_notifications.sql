-- 040_notifications.sql
-- Group-bot reminders (WeCom / DingTalk / Feishu) when a session finishes or
-- the planner asks a question. The bot webhook URL and optional signing secret
-- are sealed together in project_integrations (kind 'im_webhook'); each reminder
-- is claimed once in notification_deliveries before it is sent.
ALTER TABLE project_integrations DROP CONSTRAINT project_integrations_kind_check;
ALTER TABLE project_integrations ADD CONSTRAINT project_integrations_kind_check
  CHECK(kind IN ('zentao','im_webhook'));

CREATE TABLE notification_deliveries (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  event text NOT NULL CHECK(event IN ('run.finished','input.requested')),
  ref text NOT NULL,
  status text NOT NULL CHECK(status IN ('sending','sent','failed')),
  detail text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project_id, run_id, event, ref)
);
ALTER TABLE notification_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY notification_deliveries_read ON notification_deliveries
  FOR SELECT TO localqa_app USING(can_project(project_id));
CREATE POLICY notification_deliveries_insert ON notification_deliveries
  FOR INSERT TO localqa_app WITH CHECK(can_project(project_id,'operator'));
CREATE POLICY notification_deliveries_update ON notification_deliveries
  FOR UPDATE TO localqa_app USING(can_project(project_id,'operator'))
  WITH CHECK(can_project(project_id,'operator'));
GRANT SELECT,INSERT,UPDATE ON notification_deliveries TO localqa_app;
