-- 0219: a retired month records the sample its per-person readers were proven on (issue 699).
--
-- The per-person and per-project readers run on a named sample each month, so the record of
-- the month says which people and projects: their ids, how many there were, how many were the
-- largest spenders and where the rotating part started. Ids only, no names.

ALTER TABLE provider_usage_retired_month ADD COLUMN sample jsonb;

COMMENT ON COLUMN provider_usage_retired_month.sample IS
  'The people and projects the per-person and per-project readers were proven on for this month: kind, ids, total count, largest-spender count and rotation offset.';
