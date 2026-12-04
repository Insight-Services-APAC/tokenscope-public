-- What each person is trying from their own insights ("I'm trying this"), and
-- since which UTC day. One row per person and insight; stopping or dismissing
-- the insight deletes it. Private to the person: only their own row is visible.
CREATE TABLE insight_trial (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  finding_id  text NOT NULL,
  started_on  date NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (teammate_id, finding_id)
);

CREATE POLICY insight_trial_self ON insight_trial
  USING (teammate_id::text = current_setting('app.user_teammate_id', true))
  WITH CHECK (teammate_id::text = current_setting('app.user_teammate_id', true));
