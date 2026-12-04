-- 0218: the archive worker retires a month's partition through the owner (issue 699).
--
-- Detaching and removing a partition of provider_usage_fact needs the parent's owner, and the
-- app and its workers may connect as the non-owner role (drizzle/provision-app-role.ts). So the
-- step is a SECURITY DEFINER function owned by the migrating role, the shape 0190 uses: it does
-- one fixed thing to one fixed table, and takes no name, only a month.
--
-- It refuses unless the archive floor already covers the month (the worker moves the floor in
-- the same transaction, after every reader has been proven), and unless the leaf holds no rows,
-- so calling it cannot remove a month that is still read.

CREATE OR REPLACE FUNCTION retire_provider_lane_partition(p_month date)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
-- Empty search_path: a SECURITY DEFINER function must not resolve unqualified names through the
-- caller's path (0111). Every name below is qualified. The caller's lock_timeout applies.
SET search_path = ''
AS $$
DECLARE
  first_day date := pg_catalog.date_trunc('month', p_month)::date;
  leaf text := 'provider_usage_fact_' || pg_catalog.to_char(first_day, 'YYYY_MM');
  floor_day date;
  held bigint;
BEGIN
  IF p_month IS NULL OR p_month <> first_day THEN
    RAISE EXCEPTION 'retire_provider_lane_partition: the month must be a first day, got %', p_month;
  END IF;
  SELECT archived_through INTO floor_day FROM public.provider_usage_archive_state WHERE id = 'singleton';
  IF floor_day IS NULL OR floor_day < (first_day + interval '1 month')::date THEN
    RAISE EXCEPTION 'retire_provider_lane_partition: the archive floor (%) does not cover %', floor_day, first_day;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_inherits i
      JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE i.inhparent = pg_catalog.to_regclass('public.provider_usage_fact')
       AND n.nspname = 'public' AND c.relname = leaf
  ) THEN
    RETURN false;
  END IF;
  EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', leaf) INTO held;
  IF held > 0 THEN
    RAISE EXCEPTION 'retire_provider_lane_partition: % still holds % rows', leaf, held;
  END IF;
  EXECUTE pg_catalog.format('ALTER TABLE public.provider_usage_fact DETACH PARTITION public.%I', leaf);
  EXECUTE pg_catalog.format('DROP TABLE public.%I', leaf);
  RETURN true;
END;
$$;

COMMENT ON FUNCTION retire_provider_lane_partition(date) IS
  'Detaches and removes the empty monthly partition of provider_usage_fact for a month the archive floor already covers, as the owner. Returns false when the month has no partition. Called by archive-provider-lane after the month''s rows are deleted and the floor moved, in the same transaction (mig 0218, issue 699).';

-- Every role, as 0190 grants: the function refuses anything the floor does not already cover.
REVOKE ALL ON FUNCTION retire_provider_lane_partition(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retire_provider_lane_partition(date) TO PUBLIC;
