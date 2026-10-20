-- 038_replay_assets.sql
-- Images, fonts and stylesheets a recorded page loaded, kept by content so a
-- replay does not depend on the target still serving them (a redeploy renames
-- hashed assets) or on the viewer's browser being allowed to fetch them (the
-- app CSP is 'self'; fonts also need CORS the target does not send).
-- One row per project and sha256: every task of every session that loaded the
-- same bytes shares the file. A task's `rrweb_assets` artifact maps the URLs it
-- recorded to these hashes. Rows are immutable; the bytes live in the artifact
-- store under <project>/replay-assets/<sha256>.
CREATE TABLE replay_assets (
  project_id uuid NOT NULL REFERENCES projects(id),
  sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
  media_type text NOT NULL CHECK(media_type IN (
    'image/png','image/jpeg','image/gif','image/webp','image/avif',
    'image/svg+xml','image/x-icon','image/bmp',
    'font/woff','font/woff2','font/ttf','font/otf',
    'application/vnd.ms-fontobject','text/css')),
  bytes integer NOT NULL CHECK(bytes > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project_id,sha256)
);
ALTER TABLE replay_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE replay_assets FORCE ROW LEVEL SECURITY;
CREATE POLICY replay_assets_app_read ON replay_assets
  FOR SELECT TO localqa_app USING(can_project(project_id));
CREATE POLICY replay_assets_app_insert ON replay_assets
  FOR INSERT TO localqa_app WITH CHECK(can_project(project_id,'operator'));
CREATE POLICY replay_assets_worker_read ON replay_assets
  FOR SELECT TO localqa_worker USING(worker_project(project_id));
GRANT SELECT,INSERT ON replay_assets TO localqa_app;
GRANT SELECT ON replay_assets TO localqa_worker;
CREATE TRIGGER replay_assets_immutable BEFORE UPDATE OR DELETE ON replay_assets
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
