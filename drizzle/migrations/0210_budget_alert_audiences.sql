-- 0210 — two inbox audiences for the AI budget alerts (issue 683, ruling R4).
--   finance-readers: active, signed-in platform admins, and holders of an active finance
--                    report-access grant (the same rule as grants.finance in the report scope).
--   unit-owner:      the active, signed-in owner of the Business Unit the condition is about
--                    (alert_condition.org_unit_id), by a live cou_owner grant on that exact unit.
-- alert_audience_ids gains the unit as a fourth argument; alert_deliver reads it from the
-- condition it is delivering (a notice has none). Every existing audience keeps its arm unchanged.
-- No CHECK constraint lists audiences: they live in server/alerts/kinds.ts and in this function.

DROP FUNCTION IF EXISTS alert_audience_ids(text, uuid, uuid);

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

CREATE OR REPLACE FUNCTION alert_deliver(
  p_kind text, p_severity text, p_audience text, p_title_many text,
  p_condition uuid, p_notice uuid, p_teammate uuid, p_project uuid
)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r uuid;
  v_item uuid;
  v_added int := 0;
  v_line text;
  v_unit uuid;
BEGIN
  SELECT COALESCE(c.facts, n.facts)->>'line', c.org_unit_id INTO v_line, v_unit
    FROM (SELECT 1) one
    LEFT JOIN public.alert_condition c ON c.id = p_condition
    LEFT JOIN public.alert_notice n ON n.id = p_notice;
  FOR r IN SELECT public.alert_audience_ids(p_audience, p_teammate, p_project, v_unit) LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('alert-inbox:' || r::text || ':' || p_kind, 0));
    IF EXISTS (
      SELECT 1 FROM public.alert_delivery d JOIN public.inbox_item i ON i.id = d.inbox_item_id
       WHERE i.recipient_teammate_id = r
         AND (d.alert_condition_id = p_condition OR d.alert_notice_id = p_notice)
    ) THEN
      CONTINUE;
    END IF;
    SELECT i.id INTO v_item FROM public.inbox_item i
     WHERE i.recipient_teammate_id = r AND i.category = p_kind
       AND i.ack_state IN ('unread', 'read', 'acknowledged')
     ORDER BY i.created_at DESC LIMIT 1;
    IF v_item IS NULL THEN
      INSERT INTO public.inbox_item (recipient_teammate_id, category, severity, subject, body)
      VALUES (r, p_kind, p_severity, COALESCE(v_line, p_kind), jsonb_build_object('module', true, 'lines', '[]'::jsonb))
      RETURNING id INTO v_item;
    ELSE
      UPDATE public.inbox_item SET ack_state = 'unread', ack_at = NULL
       WHERE id = v_item AND ack_state <> 'unread';
    END IF;
    INSERT INTO public.alert_delivery (inbox_item_id, alert_condition_id, alert_notice_id)
    VALUES (v_item, p_condition, p_notice);
    PERFORM public.alert_inbox_refresh(v_item, p_title_many);
    v_added := v_added + 1;
  END LOOP;
  IF p_condition IS NOT NULL THEN
    FOR v_item IN
      UPDATE public.alert_delivery d SET removed_at = now()
        FROM public.inbox_item i
       WHERE i.id = d.inbox_item_id AND d.alert_condition_id = p_condition AND d.removed_at IS NULL
         AND i.recipient_teammate_id NOT IN (SELECT public.alert_audience_ids(p_audience, p_teammate, p_project, v_unit))
      RETURNING d.inbox_item_id
    LOOP
      PERFORM public.alert_inbox_refresh(v_item, p_title_many);
    END LOOP;
  END IF;
  PERFORM public.alert_inbox_refresh(d.inbox_item_id, p_title_many)
     FROM public.alert_delivery d
    WHERE d.removed_at IS NULL
      AND (d.alert_condition_id = p_condition OR d.alert_notice_id = p_notice);
  RETURN v_added;
END
$$;

REVOKE ALL ON FUNCTION alert_audience_ids(text, uuid, uuid, uuid) FROM PUBLIC;

-- why(once-a-month): a budget alert's key carries its month, and the spec allows each one once
-- per month. A forecast hovering at its budget would otherwise clear and re-raise on every
-- 15-minute run, and each re-raise delivers again. The app role cannot read alert_condition,
-- so this answers one question for it: has this key had an episode that is now closed?
CREATE OR REPLACE FUNCTION alert_key_closed(p_kind text, p_subject text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
           SELECT 1 FROM public.alert_condition c
            WHERE c.kind = p_kind AND c.subject_key = p_subject AND c.cleared_at IS NOT NULL)
     AND NOT EXISTS (
           SELECT 1 FROM public.alert_condition c
            WHERE c.kind = p_kind AND c.subject_key = p_subject AND c.cleared_at IS NULL)
$$;
REVOKE ALL ON FUNCTION alert_key_closed(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alert_key_closed(text, text) TO PUBLIC;
