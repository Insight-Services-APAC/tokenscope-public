-- 0266: a Copilot licence quantity may be a fraction of a seat (issue 1251).
--
-- GitHub can report a seat added or removed part way through a month as part of a seat, so a licence line can read
-- 12.483871. Both columns were integer, so Postgres refused the value (22P02) and the whole month's bill rolled
-- back with it. The quantity is kept as GitHub reports it, never rounded: the billed dollars don't come from it, but two
-- overage policies (excess-share, excess-equal) divide the included allowance by it. Whole numbers already stored read the same. Safe to run again.

ALTER TABLE copilot_pool_bill ALTER COLUMN seats TYPE numeric;
ALTER TABLE billed_unit_daily ALTER COLUMN seats TYPE numeric;
