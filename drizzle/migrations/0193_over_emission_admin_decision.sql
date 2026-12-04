-- An admin's decision on an escalated usage flag (issue 693; PO, 18 Nov 2026).
--
-- A flag the developer escalated was handed to the region's admins, and nothing could resolve
-- it: there was no admin action. The admin list (Admin, Usage flags) now offers the developer's
-- own two outcomes, "It's all correct" (accepted) and "Flag as wrong" (one session excluded),
-- and the person who escalated sees what was decided and by whom in their own flag status.
--
-- The escalation stays on the row as it was (resolved_by = who escalated, NULL for the system;
-- resolved_at = when), so these columns hold the admin's part only. They are cleared whenever
-- the developer resolves the flag again (the detector re-opened it, or a new decision).
ALTER TABLE over_emission
  ADD COLUMN admin_decided_by uuid REFERENCES teammate(id) ON DELETE SET NULL,
  ADD COLUMN admin_decided_at timestamptz,
  ADD CONSTRAINT over_emission_admin_decided_at CHECK (admin_decided_by IS NULL OR admin_decided_at IS NOT NULL);
