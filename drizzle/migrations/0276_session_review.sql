-- 0276: what a person did to one session or day in their own list: the labels they checked, and their state before the
-- last change so it can be undone. Own rows only: every statement names the person; the policy binds once a rollout
-- phase switches row security on (docs/design/rls-enforcement.md). Safe to run again.

CREATE TABLE IF NOT EXISTS session_review (
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('session', 'provider-day', 'm365-session')),
  item_id text NOT NULL,
  checked_labels text,
  checked_at timestamptz,
  undo jsonb,
  undo_after text,
  changed_at timestamptz,
  PRIMARY KEY (teammate_id, source, item_id)
);

COMMENT ON TABLE session_review IS
  'A person''s own marks on a session, provider day or Microsoft 365 session: the labels as they checked them (the check holds only while the labels are those), and what the item held before their last change there, for undo, kept until their first change after a day has passed.';

DROP POLICY IF EXISTS session_review_own ON session_review;
CREATE POLICY session_review_own ON session_review FOR ALL
  USING (teammate_id::text = current_setting('app.user_teammate_id', true))
  WITH CHECK (teammate_id::text = current_setting('app.user_teammate_id', true));
