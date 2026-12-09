-- 058_auth_profile_login_breaker_clear.sql
-- Preserve the per-version breaker row as history while allowing a platform
-- administrator to clear its effective state without creating a new profile
-- version. Runtime reads see only open rows, so existing breaker lookups and
-- joins continue to treat cleared rows as closed.
ALTER TABLE auth_profile_login_breakers
  ADD COLUMN cleared_at timestamptz;

DROP POLICY auth_profile_login_breakers_admin_read
  ON auth_profile_login_breakers;
CREATE POLICY auth_profile_login_breakers_admin_read
  ON auth_profile_login_breakers FOR SELECT TO localqa_app
  USING ((SELECT is_admin()) AND cleared_at IS NULL);
CREATE POLICY auth_profile_login_breakers_admin_update
  ON auth_profile_login_breakers FOR UPDATE TO localqa_app
  USING ((SELECT is_admin()))
  WITH CHECK ((SELECT is_admin()));
GRANT UPDATE (cleared_at) ON auth_profile_login_breakers TO localqa_app;

-- Runtime callers need only the open/closed bit. Keep breaker rows hidden by
-- RLS while allowing a scoped project member or worker to ask about its own
-- project without exposing source_session_id or the full history row.
CREATE FUNCTION auth_profile_login_breaker_open(
  requested_project_id uuid,
  requested_auth_profile_id uuid,
  requested_version integer
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
  SELECT CASE
    WHEN NOT (
      COALESCE(public.is_admin(), FALSE)
      OR public.project_role(requested_project_id) IS NOT NULL
      OR public.worker_project(requested_project_id) IS TRUE
    ) THEN FALSE
    ELSE EXISTS (
      SELECT 1 FROM public.auth_profile_login_breakers b
      WHERE b.project_id = requested_project_id
        AND b.auth_profile_id = requested_auth_profile_id
        AND b.auth_profile_version = requested_version
        AND b.cleared_at IS NULL
    )
  END
$$;
REVOKE ALL ON FUNCTION auth_profile_login_breaker_open(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_profile_login_breaker_open(uuid,uuid,integer)
  TO localqa_app, localqa_worker;

-- Existing breaker writers use INSERT ... ON CONFLICT DO NOTHING. Reopen a
-- previously cleared row in place before that conflict is evaluated, retaining
-- the historical row while recording the latest trip's session and timestamp.
CREATE FUNCTION reopen_cleared_auth_profile_login_breaker()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
BEGIN
  -- Serialize a future trip with an administrator's clear transaction, which
  -- takes the same current-profile row lock before clearing the breaker.
  PERFORM 1 FROM public.auth_profiles
   WHERE project_id = NEW.project_id AND id = NEW.auth_profile_id
   FOR UPDATE;

  UPDATE public.auth_profile_login_breakers
     SET cleared_at = NULL,
         source_session_id = NEW.source_session_id,
         opened_at = NEW.opened_at
   WHERE project_id = NEW.project_id
     AND auth_profile_id = NEW.auth_profile_id
     AND auth_profile_version = NEW.auth_profile_version
     AND cleared_at IS NOT NULL;
  IF FOUND THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION reopen_cleared_auth_profile_login_breaker() FROM PUBLIC;
CREATE TRIGGER auth_profile_login_breakers_reopen_cleared
  BEFORE INSERT ON auth_profile_login_breakers
  FOR EACH ROW
  EXECUTE FUNCTION reopen_cleared_auth_profile_login_breaker();

COMMENT ON COLUMN auth_profile_login_breakers.cleared_at IS
  'When an administrator manually cleared this profile-version breaker; NULL means open.';
COMMENT ON FUNCTION reopen_cleared_auth_profile_login_breaker() IS
  'Reopens cleared breaker history on the next invalid-credential trip.';
