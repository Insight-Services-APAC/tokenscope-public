-- 0228: which of these conditions may the viewer see, open or closed.
--
-- A queued summary email names the conditions it was composed from. Before sending, the mail run
-- asks (as the recipient, through app.user_teammate_id) which of them that person may still see.
-- It reads alert_visible_for, the one function that decides visibility for the counts and the
-- lists, with no lower bound on when a condition opened, so a condition that has closed since is
-- still judged by the recipient's current role, region and project assignments.
CREATE OR REPLACE FUNCTION alert_conditions_visible(p_kinds jsonb, p_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT DISTINCT v.condition_id
    FROM public.alert_visible_for(p_kinds, '-infinity'::timestamptz) v
   WHERE v.condition_id = ANY (p_ids)
$$;
REVOKE ALL ON FUNCTION alert_conditions_visible(jsonb, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alert_conditions_visible(jsonb, uuid[]) TO PUBLIC;
