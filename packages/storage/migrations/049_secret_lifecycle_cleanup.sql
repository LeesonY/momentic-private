-- 049_secret_lifecycle_cleanup.sql
-- Destroy secret material in the same transaction that deletes or permanently
-- revokes its owner: model profiles, auth profiles (rotation/revoke/delete),
-- runs (raw URL and captured auth state), environment run URLs and
-- soft-deleted projects. Version history stays append-only.
-- No statement in this file deletes or rewrites existing rows: orphans left by
-- earlier releases are untouched and remain an operator decision.
--
-- Why three foreign keys are dropped instead of kept:
-- model_profile_versions.credential_id, auth_profile_versions(secret_id,
-- secret_version) and runs(raw_url_secret_id, raw_url_secret_version) point
-- from immutable history to the secret rows. The version tables reject any
-- UPDATE/DELETE (immutable trigger) and terminal runs reject any change
-- (guard_run, version_guard). A NO ACTION key blocks deleting a referenced
-- secret, while ON DELETE SET NULL/CASCADE would have to rewrite or delete
-- that history and is rejected by the same guards. Destroying the secret while
-- keeping history immutable therefore needs these keys gone; the BEFORE INSERT
-- guards below keep the same 23503 check for every new reference, so only
-- deliberately destroyed secrets can be missing.

-- 1. Platform model credentials: admin-only DELETE under the existing forced
--    RLS policy platform_secret_admin (is_admin()).
GRANT DELETE ON platform_secrets TO localqa_app;

ALTER TABLE model_profile_versions
  DROP CONSTRAINT model_profile_versions_credential_id_fkey;

CREATE FUNCTION guard_model_version_credential() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
BEGIN
  IF NEW.credential_id IS NOT NULL THEN
    PERFORM 1 FROM public.platform_secrets
     WHERE id = NEW.credential_id
     FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='23503', MESSAGE='MODEL_CREDENTIAL_NOT_FOUND';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION guard_model_version_credential() FROM PUBLIC;

CREATE TRIGGER model_version_credential_exists
  BEFORE INSERT ON model_profile_versions
  FOR EACH ROW EXECUTE FUNCTION guard_model_version_credential();

-- 2. Project secrets: secret_versions stays append-only against UPDATE and
--    becomes deletable under the existing member_delete policy (project owner
--    or admin). Callers delete secret_versions before their secrets head row.
DROP TRIGGER immutable ON secret_versions;
CREATE TRIGGER immutable
  BEFORE UPDATE ON secret_versions
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

ALTER TABLE auth_profile_versions
  DROP CONSTRAINT auth_profile_versions_project_id_secret_id_secret_version_fkey;

ALTER TABLE runs
  DROP CONSTRAINT runs_project_id_raw_url_secret_id_raw_url_secret_version_fkey;
CREATE FUNCTION guard_project_secret_reference() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
DECLARE
  sid uuid;
  sver integer;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    sid := NEW.raw_url_secret_id;
    sver := NEW.raw_url_secret_version;
  ELSE
    sid := NEW.secret_id;
    sver := NEW.secret_version;
  END IF;
  IF sid IS NOT NULL THEN
    PERFORM 1 FROM public.secret_versions
     WHERE project_id = NEW.project_id
       AND secret_id = sid
       AND version = sver
     FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='23503', MESSAGE='SECRET_VERSION_NOT_FOUND';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION guard_project_secret_reference() FROM PUBLIC;

CREATE TRIGGER auth_version_secret_exists
  BEFORE INSERT ON auth_profile_versions
  FOR EACH ROW EXECUTE FUNCTION guard_project_secret_reference();

CREATE TRIGGER run_raw_url_secret_exists
  BEFORE INSERT ON runs
  FOR EACH ROW EXECUTE FUNCTION guard_project_secret_reference();


-- 3. A run freezes the live auth profile head. The existing 027 trigger
--    already locks the profile FOR SHARE and rejects deleted/revoked profiles;
--    it now also rejects a frozen version that is no longer the head, and it
--    runs when a waiting run is bound to a profile later. A concurrent secret
--    rotation (UPDATE of auth_profiles) therefore either waits for the run to
--    commit and then sees it as active (keeping the referenced version), or
--    commits first and makes this admission fail with AUTH_PROFILE_CHANGED.
CREATE OR REPLACE FUNCTION require_live_config_reference() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE eid uuid; aid uuid; head integer;
BEGIN
 IF TG_TABLE_NAME='runs' THEN
  IF TG_OP='UPDATE' THEN
   IF NEW.auth_profile_id IS NOT DISTINCT FROM OLD.auth_profile_id
      AND NEW.auth_profile_version IS NOT DISTINCT FROM OLD.auth_profile_version THEN
    RETURN NEW;
   END IF;
  ELSE
   eid:=NEW.environment_id;
  END IF;
  aid:=NEW.auth_profile_id;
 ELSIF TG_TABLE_NAME='schedules' THEN
  IF NOT NEW.enabled THEN RETURN NEW; END IF;
  eid:=NULLIF(NEW.run_template->>'environmentId','')::uuid;
  aid:=NULLIF(NEW.run_template->>'authProfileId','')::uuid;
  IF aid IS NULL AND eid IS NOT NULL THEN
   SELECT v.default_auth_profile_id INTO aid FROM public.environments e
   JOIN public.environment_versions v ON v.project_id=e.project_id AND v.environment_id=e.id AND v.version=e.version
   WHERE e.project_id=NEW.project_id AND e.id=eid;
  END IF;
 ELSIF TG_TABLE_NAME='auth_profile_versions' THEN
  eid:=NEW.environment_id;
 ELSE
  aid:=NEW.default_auth_profile_id;
 END IF;
 IF eid IS NOT NULL THEN
  PERFORM 1 FROM public.environments WHERE project_id=NEW.project_id AND id=eid AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TARGET_NOT_ALLOWED' USING ERRCODE='P0001'; END IF;
 END IF;
 IF aid IS NOT NULL THEN
  SELECT version INTO head FROM public.auth_profiles WHERE project_id=NEW.project_id AND id=aid AND deleted_at IS NULL AND NOT revoked FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AUTH_REVOKED' USING ERRCODE='P0001'; END IF;
  IF TG_TABLE_NAME='runs' AND NEW.auth_profile_version IS DISTINCT FROM head THEN
   RAISE EXCEPTION 'AUTH_PROFILE_CHANGED' USING ERRCODE='P0001';
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION require_live_config_reference() FROM PUBLIC;
CREATE TRIGGER live_run_auth_binding
  BEFORE UPDATE OF auth_profile_id,auth_profile_version ON runs
  FOR EACH ROW EXECUTE FUNCTION require_live_config_reference();

-- 4. Captured run auth states & ephemeral OTP challenges: allow cleaning up
--    terminal-run auth ciphertexts when a run, auth profile, or project is
--    deleted without violating session/import grant FKs or exposing ciphertext
--    SELECT access to non-service actors.
ALTER TABLE auth_execution_sessions
  DROP CONSTRAINT auth_execution_sessions_import_auth_state_id_fkey,
  ADD CONSTRAINT auth_execution_sessions_import_auth_state_id_fkey
    FOREIGN KEY (import_auth_state_id)
    REFERENCES run_auth_states(id) ON DELETE SET NULL;

ALTER TABLE auth_import_grants
  DROP CONSTRAINT auth_import_grants_auth_state_id_fkey,
  ADD CONSTRAINT auth_import_grants_auth_state_id_fkey
    FOREIGN KEY (auth_state_id)
    REFERENCES run_auth_states(id) ON DELETE CASCADE;

CREATE FUNCTION purge_terminal_auth_material(
  pid uuid,
  target_run_id uuid DEFAULT NULL,
  target_auth_profile_id uuid DEFAULT NULL
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
DECLARE
  removed_states integer := 0;
  cleared_otps integer := 0;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'localqa_app'
     OR NOT public.can_project(pid, 'owner')
  THEN
    RAISE insufficient_privilege USING MESSAGE='project owner required';
  END IF;
  IF target_run_id IS NULL AND target_auth_profile_id IS NULL THEN
    RETURN 0;
  END IF;

  DELETE FROM public.run_auth_states s
   USING public.runs r
   WHERE s.project_id = pid
     AND r.project_id = s.project_id
     AND r.id = s.run_id
     AND r.status IN ('completed', 'cancelled', 'failed')
     AND (target_run_id IS NULL OR s.run_id = target_run_id)
     AND (
       target_auth_profile_id IS NULL
       OR s.auth_profile_id = target_auth_profile_id
     );
  GET DIAGNOSTICS removed_states = ROW_COUNT;

  UPDATE public.auth_otp_challenges c
     SET status = 'expired',
         ciphertext = NULL,
         nonce = NULL,
         auth_tag = NULL,
         key_version = NULL
    FROM public.runs r
   WHERE c.project_id = pid
     AND r.project_id = c.project_id
     AND r.id = c.run_id
     AND r.status IN ('completed', 'cancelled', 'failed')
     AND c.status = 'submitted'
     AND (target_run_id IS NULL OR c.run_id = target_run_id)
     AND (
       target_auth_profile_id IS NULL
       OR EXISTS (
         SELECT 1 FROM public.auth_execution_sessions es
          WHERE es.id = c.auth_session_id
            AND es.project_id = pid
            AND es.auth_profile_id = target_auth_profile_id
       )
     );
  GET DIAGNOSTICS cleared_otps = ROW_COUNT;

  RETURN removed_states + cleared_otps;
END $$;
REVOKE ALL ON FUNCTION purge_terminal_auth_material(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_terminal_auth_material(uuid, uuid, uuid) TO localqa_app;

-- 5. Non-empty project soft deletion: destroy all project-scoped ciphertexts in
--    the same SECURITY DEFINER transaction before commit (can_project returns
--    false once deleted_at is set).
CREATE OR REPLACE FUNCTION delete_project(
  pid uuid, expected_version integer, confirmed_name text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
DECLARE
  existing record;
  active_runs integer;
  run_count integer;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'localqa_app'
     OR NOT public.is_admin()
  THEN
    RAISE insufficient_privilege USING MESSAGE='platform admin required';
  END IF;
  IF expected_version IS NULL OR expected_version < 1
     OR confirmed_name IS NULL OR length(confirmed_name) > 120
  THEN
    RETURN 'invalid_confirmation';
  END IF;

  SELECT id,name,version,status,deleted_at INTO existing
    FROM public.projects WHERE id=pid FOR UPDATE;
  IF NOT FOUND OR existing.deleted_at IS NOT NULL THEN RETURN 'not_found'; END IF;
  IF existing.version <> expected_version THEN RETURN 'version_conflict'; END IF;
  IF existing.name <> confirmed_name THEN RETURN 'invalid_confirmation'; END IF;

  IF public.project_is_empty(pid) THEN
    RETURN public.remove_empty_project(pid, expected_version, confirmed_name);
  END IF;

  SELECT count(*) INTO active_runs
    FROM public.runs
   WHERE project_id=pid AND status NOT IN ('completed','cancelled','failed');
  IF active_runs > 0 THEN RETURN 'active_runs'; END IF;

  SELECT count(*) INTO run_count FROM public.runs WHERE project_id=pid;

  UPDATE public.projects
     SET deleted_at=clock_timestamp(),default_model_profile_id=NULL,version=version+1
   WHERE id=pid AND version=expected_version;
  UPDATE public.schedules
     SET enabled=false,version=version+1
   WHERE project_id=pid AND enabled;
  UPDATE public.api_keys
     SET revoked_at=clock_timestamp()
   WHERE project_id=pid AND revoked_at IS NULL;
  UPDATE public.project_integrations
     SET document=jsonb_set(document,'{enabled}','false'::jsonb,true),
         credential_id=NULL,
         password_ciphertext=NULL,
         password_nonce=NULL,
         password_tag=NULL,
         password_key_version=NULL,
         version=version+1,
         updated_at=clock_timestamp()
   WHERE project_id=pid
     AND (credential_id IS NOT NULL OR COALESCE((document->>'enabled')::boolean,false));
  DELETE FROM public.secret_versions WHERE project_id=pid;
  DELETE FROM public.secrets WHERE project_id=pid;
  DELETE FROM public.run_auth_states WHERE project_id=pid;
  UPDATE public.auth_otp_challenges
     SET status='expired',
         ciphertext=NULL,
         nonce=NULL,
         auth_tag=NULL,
         key_version=NULL
   WHERE project_id=pid AND status='submitted';
  DELETE FROM public.repair_candidate_evidence e
   WHERE e.project_id=pid
     AND NOT EXISTS (
       SELECT 1 FROM public.repair_candidate_verifications v
        WHERE v.project_id=e.project_id
          AND v.id=e.verification_id
          AND v.status='running'
     );

  INSERT INTO public.audit_log(
    project_id,actor_id,action,object_id,result,redacted_summary
  ) VALUES (
    pid,public.actor_id(),'project.deleted',pid,'success',
    jsonb_build_object('empty',false,'runs',run_count)
  );
  RETURN 'deleted';
END $$;
REVOKE ALL ON FUNCTION delete_project(uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_project(uuid,integer,text) TO localqa_app;
