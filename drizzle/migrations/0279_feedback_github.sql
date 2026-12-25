-- 0279: every piece of feedback becomes a GitHub issue by itself, when an admin turns that on.
-- Safe while the version before runs: it names its columns, and every new one has a default or may be empty.
-- Policies only, not switched on, like 0278. Safe to run again.

ALTER TABLE feedback_setting ADD COLUMN IF NOT EXISTS issues boolean NOT NULL DEFAULT false;
ALTER TABLE feedback_setting ADD COLUMN IF NOT EXISTS app_id text;

ALTER TABLE feedback_message ADD COLUMN IF NOT EXISTS to_github boolean NOT NULL DEFAULT false;
ALTER TABLE feedback_message ADD COLUMN IF NOT EXISTS github_comment_id bigint;
ALTER TABLE feedback_message ADD COLUMN IF NOT EXISTS github_login text;
CREATE UNIQUE INDEX IF NOT EXISTS feedback_message_by_comment ON feedback_message (github_comment_id)
  WHERE github_comment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS feedback_issue (
  feedback_id uuid PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
  repository  text NOT NULL,
  link_origin text,
  number      integer,
  queued_at   timestamptz NOT NULL,
  busy_until  timestamptz,
  tries       integer NOT NULL DEFAULT 0,
  problem     text,
  seen_state  text NOT NULL DEFAULT 'open' CHECK (seen_state IN ('open', 'fixed', 'not-planned')),
  seen_at     timestamptz,
  state_from_github_at timestamptz,
  checked_at  timestamptz,
  stopped     text CHECK (stopped IN ('gone', 'moved'))
);
CREATE INDEX IF NOT EXISTS feedback_issue_by_number ON feedback_issue (number);

CREATE TABLE IF NOT EXISTS feedback_github (
  repository       text PRIMARY KEY,
  issues_read_to   timestamptz NOT NULL,
  comments_read_to timestamptz NOT NULL,
  wait_until       timestamptz,
  problem          text,
  problem_since    timestamptz
);

COMMENT ON COLUMN feedback_message.to_github IS 'True when the message is to become a comment on the issue; it has, once github_comment_id is set.';
COMMENT ON COLUMN feedback_message.github_comment_id IS 'The GitHub comment this message became, or came from. One message per comment.';
COMMENT ON TABLE feedback_issue IS
  'One row per piece of feedback sent while issues are made by themselves: the issue, who is working on it now, and what GitHub last said. Goes with the feedback; the issue in GitHub stays.';
COMMENT ON COLUMN feedback_issue.state_from_github_at IS 'The feedback.state_set_at of the last state GitHub gave. Equal to it now: the state is GitHub''s. Different: a person set it since.';
COMMENT ON TABLE feedback_github IS 'How far each repository has been read, and what is wrong with the connection.';

REVOKE ALL ON feedback_issue, feedback_github FROM PUBLIC;

DROP POLICY IF EXISTS feedback_issue_admin ON feedback_issue;
CREATE POLICY feedback_issue_admin ON feedback_issue FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');
-- No text and no name in the row, and whoever opens a picture from its issue needs it below.
DROP POLICY IF EXISTS feedback_issue_read ON feedback_issue;
CREATE POLICY feedback_issue_read ON feedback_issue FOR SELECT USING (true);
DROP POLICY IF EXISTS feedback_issue_own_send ON feedback_issue;
CREATE POLICY feedback_issue_own_send ON feedback_issue FOR INSERT
  WITH CHECK (number IS NULL AND EXISTS (SELECT 1 FROM feedback f WHERE f.id = feedback_id
                                            AND f.teammate_id::text = current_setting('app.user_teammate_id', true)));

DROP POLICY IF EXISTS feedback_github_admin ON feedback_github;
CREATE POLICY feedback_github_admin ON feedback_github FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');

DROP POLICY IF EXISTS feedback_picture_issue_read ON feedback_picture;
CREATE POLICY feedback_picture_issue_read ON feedback_picture FOR SELECT
  USING (EXISTS (SELECT 1 FROM feedback_issue i WHERE i.feedback_id = feedback_picture.feedback_id)
         AND EXISTS (SELECT 1 FROM feedback_setting s WHERE s.issues));
