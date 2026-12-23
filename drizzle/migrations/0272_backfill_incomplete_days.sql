-- 0272: the UTC days a GitHub backfill could not read whole (issue 1271).
--
-- A backfill runs in slices, one worker run each, so the days are kept on the request until it finishes; a request
-- that ends with any is marked failed and its message names them. The count (unasserted, 0248) stays: it adds up
-- people and whole days, so it cannot say which days are missing.
-- A GitHub request now ends on the last finished UTC day. One queued before this version still ends on today, which
-- GitHub cannot report whole, so it is cut back to yesterday; one for today alone runs and says so if today was not whole.
-- One already running with incomplete days has a count but not the days, so it ends here as failed, to be requested again.
-- It is not restarted: the previous version may still be working on it, and would move a reset cursor on again. The count
-- stays for the same reason: if that worker finishes the request after this, it reads the count and fails it too.
-- Safe to run again: the second run finds nothing left to change.
ALTER TABLE reconciliation_backfill_request ADD COLUMN IF NOT EXISTS incomplete_days date[] NOT NULL DEFAULT '{}';

UPDATE reconciliation_backfill_request
   SET end_date = (now() AT TIME ZONE 'UTC')::date - 1
 WHERE provider = 'github' AND status IN ('pending', 'running')
   AND end_date >= (now() AT TIME ZONE 'UTC')::date AND start_date < (now() AT TIME ZONE 'UTC')::date;

UPDATE reconciliation_backfill_request
   SET status = 'failed', finished_at = now(),
       error = 'GitHub did not return every day whole, and TokenScope was updated before the days were recorded. The usage it left out is unchanged in TokenScope; request the backfill again'
 WHERE provider = 'github' AND status = 'running' AND unasserted > 0 AND incomplete_days = '{}';
