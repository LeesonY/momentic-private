-- 060_auth_profile_login_breaker_clear_function.sql
-- Clearing changes a row so it no longer satisfies the 058 open-row SELECT
-- policy. PostgreSQL applies that SELECT policy to UPDATE visibility as well;
-- expose one narrowly scoped definer operation instead of direct row UPDATE.
REVOKE UPDATE (cleared_at) ON auth_profile_login_breakers FROM localqa_app;
DROP POLICY auth_profile_login_breakers_admin_update
  ON auth_profile_login_breakers;

CREATE FUNCTION public.clear_auth_profile_login_breaker_admin(
  requested_auth_profile_id uuid
)
RETURNS TABLE(project_id uuid, auth_profile_version integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public
SET row_security TO off
AS $$
DECLARE
  current_project_id uuid;
  current_profile_version integer;
BEGIN
  IF NOT COALESCE(public.is_admin(), FALSE) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'FORBIDDEN';
  END IF;

  SELECT ap.project_id, ap.version
    INTO current_project_id, current_profile_version
    FROM public.auth_profiles ap
   WHERE ap.id = requested_auth_profile_id
     AND ap.deleted_at IS NULL
     AND NOT ap.revoked
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE public.auth_profile_login_breakers b
     SET cleared_at = clock_timestamp()
   WHERE b.project_id = current_project_id
     AND b.auth_profile_id = requested_auth_profile_id
     AND b.auth_profile_version = current_profile_version
     AND b.cleared_at IS NULL;

  RETURN QUERY SELECT current_project_id, current_profile_version;
END;
$$;
REVOKE ALL ON FUNCTION public.clear_auth_profile_login_breaker_admin(uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.clear_auth_profile_login_breaker_admin(uuid)
  TO localqa_app;

COMMENT ON FUNCTION public.clear_auth_profile_login_breaker_admin(uuid) IS
  'Admin-only, profile-locked clear of the active auth-profile-version breaker; application audit is committed in the caller transaction.';
