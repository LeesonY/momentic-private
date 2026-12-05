-- Project members may see only the directory fields of members in a project
-- they can already read. Do not widen the general users table policy.
CREATE FUNCTION project_member_directory(pid uuid)
RETURNS TABLE(user_id uuid, role text, display_name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
  SELECT pm.user_id, pm.role, u.display_name, u.email
  FROM public.project_members pm
  JOIN public.users u ON u.id = pm.user_id
  WHERE pm.project_id = pid
    AND public.can_project(pid, 'viewer')
  ORDER BY pm.user_id
$$;
REVOKE ALL ON FUNCTION project_member_directory(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION project_member_directory(uuid) TO localqa_app;
