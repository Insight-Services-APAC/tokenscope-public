-- why(invariant): m365_usage_on() stays the switch alone, so the builders keep building Microsoft rows while disconnected; m365_usage_visible() adds the connected tenant and is what live readers use.
CREATE OR REPLACE FUNCTION m365_usage_visible() RETURNS boolean
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.m365_usage_on()
     AND EXISTS (SELECT 1 FROM public.m365_tenant t WHERE t.disconnected_at IS NULL)
$$;
REVOKE ALL ON FUNCTION m365_usage_visible() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION m365_usage_visible() TO PUBLIC;
