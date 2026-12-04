-- 039_project_integrations.sql
-- Per-project links to outside trackers. ZenTao (禅道) only for now: the
-- address, account, product and default assignees live in document; the
-- password is sealed with the platform vault (AAD binds project, credential_id
-- and purpose 'zentao_password') and is never returned by the API.
CREATE TABLE project_integrations (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('zentao')),
  document jsonb NOT NULL,
  credential_id uuid,
  password_ciphertext bytea,
  password_nonce bytea,
  password_tag bytea,
  password_key_version integer,
  version integer NOT NULL DEFAULT 1 CHECK(version > 0),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project_id, kind),
  CHECK((credential_id IS NULL) = (password_ciphertext IS NULL)
    AND (password_ciphertext IS NULL) = (password_nonce IS NULL)
    AND (password_nonce IS NULL) = (password_tag IS NULL)
    AND (password_tag IS NULL) = (password_key_version IS NULL))
);
ALTER TABLE project_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_integrations FORCE ROW LEVEL SECURITY;
-- Members read the settings (the API decides who may use the credential);
-- only owners change them.
CREATE POLICY project_integrations_read ON project_integrations
  FOR SELECT TO localqa_app USING(can_project(project_id));
CREATE POLICY project_integrations_insert ON project_integrations
  FOR INSERT TO localqa_app WITH CHECK(can_project(project_id,'owner'));
CREATE POLICY project_integrations_update ON project_integrations
  FOR UPDATE TO localqa_app USING(can_project(project_id,'owner'))
  WITH CHECK(can_project(project_id,'owner'));
GRANT SELECT,INSERT,UPDATE ON project_integrations TO localqa_app;
