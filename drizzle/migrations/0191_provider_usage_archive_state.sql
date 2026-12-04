-- 0191 — the provider lane's archive floor (issue 675, performance.md P12).
--
-- P12: person-level detail in the provider lane is kept 13 months (a dial), on
-- the ledger-archive pattern: an archived-through floor below which the
-- per-person rollup refresh is clamped, so a re-tag, a re-home or any other
-- full-history refresh can never change a figure below it, and reads below it
-- use the rollup and the per-unit aggregates. A month is archived only after the
-- per-unit aggregates, usage AND billed, hold it; the billed one does not exist
-- yet (issue 699), so the archiver is built and switched off, and refuses even
-- when switched on (server/workers/archive-provider-lane.ts). Nothing is ever
-- dropped until then: this floor stays NULL.
--
-- The same shape as ledger_archive_state (0056), for attribution_record: one row,
-- a stored watermark rather than a live min(date), because a late row in the
-- DEFAULT partition would otherwise pull the boundary backwards.
--
-- `archived_through` is the first day still held: provider rows with date before
-- it have been retired. NULL until the first month is archived (no clamp).

CREATE TABLE provider_usage_archive_state (
  id               text PRIMARY KEY DEFAULT 'singleton' CHECK (id = 'singleton'),
  archived_through date,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

INSERT INTO provider_usage_archive_state (id, archived_through) VALUES ('singleton', NULL);

REVOKE ALL ON TABLE provider_usage_archive_state FROM PUBLIC;

COMMENT ON TABLE provider_usage_archive_state IS
  'The provider lane''s archive floor (P12, issue 675): archived_through is the first day of provider_usage_fact still held; NULL = nothing archived. The usage-rollup per-person refresh never rewrites rollup rows before it. Moved only by archive-provider-lane, which is off and refuses until the billed per-unit aggregate exists (issue 699).';
