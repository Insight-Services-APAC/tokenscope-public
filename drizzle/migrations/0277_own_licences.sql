-- 0277: a person may read their own Copilot seat and their own OpenAI bill lines, to see what their use really cost.
-- The roster and the OpenAI tables stay readable by admins only; these functions answer for the signed-in person
-- (app.user_teammate_id) and nobody else. SECURITY DEFINER runs them as the tables' owner.
CREATE OR REPLACE FUNCTION my_copilot_seats()
  RETURNS TABLE (provider_enterprise_id uuid, enterprise_slug text, license_org text, created_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT r.provider_enterprise_id, pe.external_id, r.license_org, r.created_at
    FROM public.copilot_seat_roster r
    JOIN public.provider_enterprise pe ON pe.id = r.provider_enterprise_id
   WHERE r.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
$$;
REVOKE ALL ON FUNCTION my_copilot_seats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_copilot_seats() TO PUBLIC;

CREATE OR REPLACE FUNCTION my_openai_bill_lines(from_day date, to_day date)
  RETURNS TABLE (product text, amount_usd numeric, charged boolean, complete boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT l.product, l.amount_usd, l.in_charged, l.complete AND l.unpriced = 0
    FROM public.v_bill_line l
   WHERE l.provider = 'openai' AND l.held = 'person'
     AND l.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
     AND l.period_date >= from_day AND l.period_date < to_day
$$;
REVOKE ALL ON FUNCTION my_openai_bill_lines(date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_openai_bill_lines(date, date) TO PUBLIC;

-- The billing plans of the OpenAI workspaces the person is matched in.
CREATE OR REPLACE FUNCTION my_openai_plans()
  RETURNS TABLE (connection_id uuid, billing_plan text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.connection_id, pe.openai_billing_plan
    FROM public.openai_workspace_user u
    JOIN public.provider_enterprise pe ON pe.id = u.connection_id
   WHERE u.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
     AND NOT u.identity_conflict
$$;
REVOKE ALL ON FUNCTION my_openai_plans() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_openai_plans() TO PUBLIC;

-- The days those workspaces were read on another plan than the dollar one, which the rules for an unread bill day need.
CREATE OR REPLACE FUNCTION my_openai_other_plan_days()
  RETURNS TABLE (connection_id uuid, usage_day date, billing_plan text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT d.connection_id, d.usage_day, d.billing_plan
    FROM public.openai_workspace_usage_day d
   WHERE d.billing_plan <> 'enterprise-usd'
     AND d.connection_id IN (SELECT u.connection_id FROM public.openai_workspace_user u
                              WHERE u.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
                                AND NOT u.identity_conflict)
$$;
REVOKE ALL ON FUNCTION my_openai_other_plan_days() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_openai_other_plan_days() TO PUBLIC;
