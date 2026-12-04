-- One AI budget, item 14 (issue 683): a company budget, a budget per tool, and
-- a budget per Business Unit, all kept in `allocation` as month rows.
--
-- Company rows have no scope id, so scope_id becomes nullable and a shape CHECK
-- keeps it NOT NULL for every other scope. `tool` (null = all tools) exists on
-- company rows only. Company and unit rows are whole UTC calendar months, so a
-- year is twelve rows and a year row can never collide with a month row.
--
-- The overlap EXCLUDE is rebuilt on null-safe keys: NULL never conflicts in an
-- exclusion, so a second company row would slip through without the COALESCEs.
-- The zero uuid is the same stand-in 0052 uses for teammate_id.
--
-- Every reader of `allocation` filters on its own scope_type (ratchet:
-- tests/unit/app/allocation-scope-filter-683.test.ts), so the new rows never
-- reach a project reader.

ALTER TABLE allocation ALTER COLUMN scope_id DROP NOT NULL;
ALTER TABLE allocation ADD COLUMN tool text;

-- 0131's scope_type check, widened to the company scope. Dropped and re-added
-- under the same name, and left NOT VALID like the original (the 0131 test pins
-- that, so a deploy can never fail on an old row).
ALTER TABLE allocation DROP CONSTRAINT IF EXISTS allocation_scope_type_check;
ALTER TABLE allocation
  ADD CONSTRAINT allocation_scope_type_check
  CHECK (scope_type IN ('teammate', 'project', 'cou', 'region', 'company')) NOT VALID;

ALTER TABLE allocation
  ADD CONSTRAINT allocation_company_scope_id_check
  CHECK ((scope_type = 'company') = (scope_id IS NULL)) NOT VALID;

ALTER TABLE allocation
  ADD CONSTRAINT allocation_tool_company_only_check
  CHECK (tool IS NULL OR (scope_type = 'company' AND tool ~ '^[a-z0-9][a-z0-9_-]*$')) NOT VALID;

ALTER TABLE allocation
  ADD CONSTRAINT allocation_budget_month_check
  CHECK (
    scope_type NOT IN ('company', 'cou')
    OR (
      NOT lower_inf(effective) AND NOT upper_inf(effective)
      AND lower_inc(effective) AND NOT upper_inc(effective)
      AND (lower(effective) AT TIME ZONE 'UTC') = date_trunc('month', lower(effective) AT TIME ZONE 'UTC')
      AND (upper(effective) AT TIME ZONE 'UTC') = (lower(effective) AT TIME ZONE 'UTC') + interval '1 month'
    )
  ) NOT VALID;

-- Every existing row has a scope id and no tool, so the two shape checks hold
-- by construction. The month check is validated when no row breaks it; a row
-- that does (only a unit row can) leaves the check enforced for new and changed
-- rows and unvalidated, instead of stopping the migration.
ALTER TABLE allocation VALIDATE CONSTRAINT allocation_company_scope_id_check;
ALTER TABLE allocation VALIDATE CONSTRAINT allocation_tool_company_only_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM allocation
    WHERE scope_type IN ('company', 'cou')
      AND NOT (
        NOT lower_inf(effective) AND NOT upper_inf(effective)
        AND lower_inc(effective) AND NOT upper_inc(effective)
        AND (lower(effective) AT TIME ZONE 'UTC') = date_trunc('month', lower(effective) AT TIME ZONE 'UTC')
        AND (upper(effective) AT TIME ZONE 'UTC') = (lower(effective) AT TIME ZONE 'UTC') + interval '1 month'
      )
  ) THEN
    ALTER TABLE allocation VALIDATE CONSTRAINT allocation_budget_month_check;
  END IF;
END $$;

ALTER TABLE allocation DROP CONSTRAINT IF EXISTS allocation_scope_dev_kind_eff_excl;

ALTER TABLE allocation ADD CONSTRAINT allocation_scope_dev_kind_eff_excl
  EXCLUDE USING gist (
    scope_type WITH =,
    COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    COALESCE(tool, '*') WITH =,
    COALESCE(teammate_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    allocation_kind WITH =,
    effective WITH &&
  )
  WHERE (allocation_kind <> 'top-up');

-- A Business Unit owner writes their own unit's budget rows. Like every policy
-- on this table it is not what protects the app connection (the route checks
-- ownership); it is the database-level statement of the same rule.
CREATE POLICY allocation_cou_owner_budget ON allocation
  FOR ALL
  USING (
    scope_type = 'cou'
    AND EXISTS (
      SELECT 1 FROM cou_owner co
      WHERE co.org_unit_id = allocation.scope_id
        AND co.teammate_id::text = current_setting('app.user_teammate_id', true)
        AND co.revoked_at IS NULL
    )
  )
  WITH CHECK (
    scope_type = 'cou'
    AND EXISTS (
      SELECT 1 FROM cou_owner co
      WHERE co.org_unit_id = allocation.scope_id
        AND co.teammate_id::text = current_setting('app.user_teammate_id', true)
        AND co.revoked_at IS NULL
    )
  );
