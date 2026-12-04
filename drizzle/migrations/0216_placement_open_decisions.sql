-- 0216: the placement worker keeps the number of open placement decisions beside the org setup settings.
--
-- The Placement entry in the admin sidebar shows how many decisions wait for a platform admin. Working
-- the decisions out reads every person's evidence, which is too heavy for the call that draws the
-- sidebar, so the placement worker (and a dismissal) stores the count and when it was worked out, and
-- the sidebar call reads this one row. NULL means no count yet or no top of the organisation set.
-- The row stays platform-admin only under RLS (0161).
ALTER TABLE org_setup_setting
  ADD COLUMN open_decisions integer,
  ADD COLUMN open_decisions_at timestamptz,
  ADD CONSTRAINT org_setup_setting_open_decisions_nonneg CHECK (open_decisions IS NULL OR open_decisions >= 0);

COMMENT ON COLUMN org_setup_setting.open_decisions IS
  'Open placement decisions as of open_decisions_at, written by the placement worker. NULL when not counted.';
