-- What each Business Unit's chargeback read when a month was recorded, so Finance
-- can say which units moved after the record. 0128 kept only month totals and
-- left per-unit lines out until something showed them; the Finance scope now does.
--
-- One row per (Business Unit, region, lane) at the grain of v_finance_chargeback_month,
-- the same view Finance reads for "now", so both sides are like for like.
-- units_recorded marks a snapshot that carries these rows: a month recorded before
-- this migration has none, and its absence is not "every unit read zero".
ALTER TABLE reporting_snapshot
  ADD COLUMN units_recorded boolean NOT NULL DEFAULT false;

CREATE TABLE reporting_snapshot_charge (
  period_month date NOT NULL REFERENCES reporting_snapshot(period_month) ON DELETE CASCADE,
  cost_owning_unit_id uuid,
  region_id uuid,
  tool text,
  charge_usd numeric(14,6) NOT NULL
);
CREATE UNIQUE INDEX reporting_snapshot_charge_key_idx ON reporting_snapshot_charge (
  period_month,
  coalesce(cost_owning_unit_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(region_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(tool, '')
);

COMMENT ON TABLE reporting_snapshot_charge IS
  'The per-Business-Unit, per-lane chargeback a month read when it was recorded (v_finance_chargeback_month grain). Read by the Finance scope to show what changed after the record. Written once at record time, never updated.';
