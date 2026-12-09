-- 0237 — the warning for a budget that ends while the project carries on.
--   project_budget_end_ack: the manager's "it is meant to end" for one budget end. It names the
--   last budget day it was said about, so a later budget that ends on another day can warn again.
--   alert_audience_ids gains 'project-managers': the project's current managers, active and
--   signed in, and nobody else (not contributors, not Business Unit owners). Every other arm is
--   unchanged from 0210.
-- RLS stays off on the new table until the rollout phase switches it on; the route checks the
-- manager's authority in SQL.

CREATE TABLE project_budget_end_ack (
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  budget_end_day date NOT NULL,
  acknowledged_by uuid NOT NULL REFERENCES teammate(id),
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  audit_event_id uuid NOT NULL,
  PRIMARY KEY (project_id, budget_end_day)
);

CREATE OR REPLACE FUNCTION alert_audience_ids(p_audience text, p_teammate uuid, p_project uuid, p_org_unit uuid)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_audience = 'self' THEN
    RETURN QUERY
      SELECT t.id FROM public.teammate t
       WHERE t.id = p_teammate AND t.is_active AND t.signed_in_at IS NOT NULL;
  ELSIF p_audience = 'project-people' THEN
    RETURN QUERY
      SELECT t.id FROM public.teammate t
       WHERE t.is_active AND t.signed_in_at IS NOT NULL
         AND t.id IN (
           SELECT pa.teammate_id FROM public.project_assignment pa
            WHERE pa.project_id = p_project AND pa.role = 'manager' AND pa.effective @> now()
           UNION
           SELECT u.teammate_id FROM public.v_complete_usage u
            WHERE u.project_id = p_project
              AND u.ts_event >= date_trunc('month', (now() AT TIME ZONE 'UTC') - interval '1 month') AT TIME ZONE 'UTC');
  ELSIF p_audience = 'project-managers' THEN
    RETURN QUERY
      SELECT t.id FROM public.teammate t
       WHERE t.is_active AND t.signed_in_at IS NOT NULL
         AND t.id IN (
           SELECT pa.teammate_id FROM public.project_assignment pa
            WHERE pa.project_id = p_project AND pa.role = 'manager' AND pa.effective @> now());
  ELSIF p_audience = 'finance-readers' THEN
    RETURN QUERY
      SELECT t.id FROM public.teammate t
       WHERE t.is_active AND t.signed_in_at IS NOT NULL
         AND (t.role = 'platform-admin'
              OR EXISTS (SELECT 1 FROM public.report_access_grant g
                          WHERE g.teammate_id = t.id AND g.permission = 'finance'
                            AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())));
  ELSIF p_audience = 'unit-owner' THEN
    RETURN QUERY
      SELECT t.id FROM public.teammate t
       WHERE p_org_unit IS NOT NULL AND t.is_active AND t.signed_in_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.cou_owner co
                      WHERE co.teammate_id = t.id AND co.org_unit_id = p_org_unit AND co.revoked_at IS NULL);
  END IF;
  -- Page audiences reach no inbox: nothing.
END
$$;


REVOKE ALL ON FUNCTION alert_audience_ids(text, uuid, uuid, uuid) FROM PUBLIC;
