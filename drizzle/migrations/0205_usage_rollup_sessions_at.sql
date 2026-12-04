-- The rollup's two currency witnesses, restated by a writer that ALSO restates
-- usage_session_daily (issue 768, review of PR 770).
--
-- The read gate (server/usage/rollup-gate.ts) and the worker's write signal take
-- usage_rollup_slice.rebuilt_at and usage_rollup_daily.refresh_at as proof that a
-- write was taken. Since 0204 that proof also covers the session rows, which the
-- worker restates in the same transaction. A worker of the PREVIOUS release does
-- not: during migrate-on-boot it keeps running beside the new one, and a write it
-- takes after 0204's seed would leave fresh stamps over stale session rows, with
-- nothing to rebuild them (the signal would read the slice as current).
--
-- `sessions_at` is written only by the worker that restates both tables, in the
-- same statement as rebuilt_at / refresh_at. The witnesses read it instead. A
-- previous-release worker never sets it: its stamps leave it NULL or older than the
-- write, so the slice stays signalled and the gate stays closed until the new
-- worker rebuilds it.
--
-- Nothing is backfilled. Both start NULL: a day with a write inside the worker's
-- write lookback (two days) is signalled and rebuilt on the next ticks, and until
-- then its readers take the view, as for any write not yet taken. A day with no
-- such write was in 0204's seed and needs no witness. A file of its own, so its
-- brief ACCESS EXCLUSIVE locks are not held for the length of 0204's seed.

ALTER TABLE usage_rollup_slice ADD COLUMN sessions_at timestamptz;
ALTER TABLE usage_rollup_daily ADD COLUMN sessions_at timestamptz;

COMMENT ON COLUMN usage_rollup_slice.sessions_at IS
  'When the (day, tool) slice of BOTH usage_rollup_daily and usage_session_daily was last rebuilt for everyone, by a worker that writes both in one statement. The read gate and the write signal trust this, not rebuilt_at (mig 0205).';
COMMENT ON COLUMN usage_rollup_daily.sessions_at IS
  'When this cell was last written by a worker that restates usage_session_daily in the same transaction. The per-person currency witness reads this, not refresh_at (mig 0205).';
