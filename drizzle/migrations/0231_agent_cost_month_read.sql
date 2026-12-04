-- What the export reader last read for each month, so a month is read again
-- only when its run changed (an empty month is no longer re-read each time)
-- and a warning about unreadable rows outlives the pass that found them.
-- run_key is the month's run id as the reader forms it (one id, or the ids of
-- several exports joined). first_malformed_day is the earliest day a tagged
-- row that could not be read may belong to; delivery is held before it.
CREATE TABLE agent_cost_month_read (
  month date PRIMARY KEY,
  run_key text NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  malformed_tagged_rows integer NOT NULL DEFAULT 0,
  first_malformed_day date,
  CONSTRAINT agent_cost_month_read_malformed_chk CHECK (malformed_tagged_rows >= 0 AND (malformed_tagged_rows > 0) = (first_malformed_day IS NOT NULL))
);

-- Same policies and grants as agent_cost_read_status (0230): every signed-in role
-- reads, the worker lane and platform-admin write.
REVOKE ALL ON agent_cost_month_read FROM PUBLIC;
CREATE POLICY agent_cost_month_read_read ON agent_cost_month_read FOR SELECT
  USING (coalesce(current_setting('app.user_role', true), '') <> '');
CREATE POLICY agent_cost_month_read_admin ON agent_cost_month_read FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));
