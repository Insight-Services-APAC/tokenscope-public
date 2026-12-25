-- 0278: feedback people send from any page, the messages under it, one picture each, and the admin's switches.
-- Policies only, not switched on, like 0217 and 0276: a table with row security on and not forced stops the boot gate,
-- so the rollout turns it on (docs/design/rls-enforcement.md). Until then every statement names the person itself.
-- Safe to run again.

CREATE TABLE IF NOT EXISTS feedback (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teammate_id  uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('wrong', 'idea')),
  text         text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 2000),
  page_path    text NOT NULL,
  page_name    text NOT NULL,
  sender_role  text NOT NULL,
  app_version  text NOT NULL,
  browser      text NOT NULL,
  state        text NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'noted', 'fixed', 'not-planned')),
  state_set_at timestamptz NOT NULL,
  issue_url    text,
  created_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_by_person ON feedback (teammate_id, created_at);
CREATE INDEX IF NOT EXISTS feedback_by_state ON feedback (state, created_at);

CREATE TABLE IF NOT EXISTS feedback_message (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  feedback_id        uuid NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  seq                bigint GENERATED ALWAYS AS IDENTITY,
  author_teammate_id uuid REFERENCES teammate(id) ON DELETE SET NULL,
  from_admin         boolean NOT NULL,
  text               text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 2000),
  created_at         timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_message_by_feedback ON feedback_message (feedback_id, seq);

CREATE TABLE IF NOT EXISTS feedback_picture (
  feedback_id uuid PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('image/jpeg', 'image/webp')),
  bytes       bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 1048576)
);

CREATE TABLE IF NOT EXISTS feedback_setting (
  key        text PRIMARY KEY DEFAULT 'policy' CHECK (key = 'policy'),
  enabled    boolean NOT NULL,
  pictures   boolean NOT NULL,
  repository text,
  updated_by uuid REFERENCES teammate(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE feedback IS
  'Feedback a person sent, with the page, version, browser and role it was sent with. Deleted by its sender, with the person, or 90 days after it was set to Fixed or Not planned.';
COMMENT ON TABLE feedback_message IS 'Messages under a piece of feedback: the sender''s and the admins'' answers. They go with the feedback.';
COMMENT ON TABLE feedback_picture IS 'The one picture of a piece of feedback, as its sender covered it. Deleted 90 days after the feedback was sent.';
COMMENT ON TABLE feedback_setting IS 'One row; no row means people can send, pictures are off and no GitHub repository is set.';

REVOKE ALL ON feedback, feedback_message, feedback_picture, feedback_setting FROM PUBLIC;

DROP POLICY IF EXISTS feedback_admin ON feedback;
CREATE POLICY feedback_admin ON feedback FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');
DROP POLICY IF EXISTS feedback_own_read ON feedback;
CREATE POLICY feedback_own_read ON feedback FOR SELECT
  USING (teammate_id::text = current_setting('app.user_teammate_id', true));
DROP POLICY IF EXISTS feedback_own_send ON feedback;
CREATE POLICY feedback_own_send ON feedback FOR INSERT
  WITH CHECK (teammate_id::text = current_setting('app.user_teammate_id', true) AND state = 'new' AND issue_url IS NULL);
-- The only change a sender causes: writing back sets it to New.
DROP POLICY IF EXISTS feedback_own_reopen ON feedback;
CREATE POLICY feedback_own_reopen ON feedback FOR UPDATE
  USING (teammate_id::text = current_setting('app.user_teammate_id', true))
  WITH CHECK (teammate_id::text = current_setting('app.user_teammate_id', true) AND state = 'new');
DROP POLICY IF EXISTS feedback_own_delete ON feedback;
CREATE POLICY feedback_own_delete ON feedback FOR DELETE
  USING (teammate_id::text = current_setting('app.user_teammate_id', true));

DROP POLICY IF EXISTS feedback_message_admin ON feedback_message;
CREATE POLICY feedback_message_admin ON feedback_message FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');
DROP POLICY IF EXISTS feedback_message_own_read ON feedback_message;
CREATE POLICY feedback_message_own_read ON feedback_message FOR SELECT
  USING (EXISTS (SELECT 1 FROM feedback f WHERE f.id = feedback_id
                    AND f.teammate_id::text = current_setting('app.user_teammate_id', true)));
DROP POLICY IF EXISTS feedback_message_own_send ON feedback_message;
CREATE POLICY feedback_message_own_send ON feedback_message FOR INSERT
  WITH CHECK (NOT from_admin AND author_teammate_id::text = current_setting('app.user_teammate_id', true)
              AND EXISTS (SELECT 1 FROM feedback f WHERE f.id = feedback_id
                             AND f.teammate_id::text = current_setting('app.user_teammate_id', true)));

DROP POLICY IF EXISTS feedback_picture_admin ON feedback_picture;
CREATE POLICY feedback_picture_admin ON feedback_picture FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');
DROP POLICY IF EXISTS feedback_picture_own_read ON feedback_picture;
CREATE POLICY feedback_picture_own_read ON feedback_picture FOR SELECT
  USING (EXISTS (SELECT 1 FROM feedback f WHERE f.id = feedback_id
                    AND f.teammate_id::text = current_setting('app.user_teammate_id', true)));
DROP POLICY IF EXISTS feedback_picture_own_send ON feedback_picture;
CREATE POLICY feedback_picture_own_send ON feedback_picture FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM feedback f WHERE f.id = feedback_id
                         AND f.teammate_id::text = current_setting('app.user_teammate_id', true)));

DROP POLICY IF EXISTS feedback_setting_read ON feedback_setting;
CREATE POLICY feedback_setting_read ON feedback_setting FOR SELECT USING (true);
DROP POLICY IF EXISTS feedback_setting_write ON feedback_setting;
CREATE POLICY feedback_setting_write ON feedback_setting FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');

-- Take one person's notice about one thing out for good, with what their inbox still says about it. alert_undeliver
-- is not enough: it leaves the last line's words in the closed item, and an item the person closed keeps its lines
-- after the notice itself is swept. So the items are found by the thing's id in what they say.
CREATE OR REPLACE FUNCTION alert_remove_notice(p_kind text, p_teammate uuid, p_subject text, p_entity uuid, p_title_many text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_items uuid[];
  v_item uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('alert-inbox:' || p_teammate::text || ':' || p_kind, 0));
  SELECT COALESCE(array_agg(x.id), '{}') INTO v_items FROM (
    SELECT i.id FROM public.inbox_item i
     WHERE i.recipient_teammate_id = p_teammate AND i.category = p_kind
       AND position(p_entity::text IN i.body::text) > 0
     FOR UPDATE
  ) x;
  DELETE FROM public.alert_notice
   WHERE kind = p_kind AND teammate_id = p_teammate AND subject_key = p_subject;
  FOREACH v_item IN ARRAY v_items LOOP
    IF EXISTS (SELECT 1 FROM public.alert_delivery d WHERE d.inbox_item_id = v_item AND d.removed_at IS NULL) THEN
      PERFORM public.alert_inbox_refresh(v_item, p_title_many);
    ELSE
      DELETE FROM public.inbox_item WHERE id = v_item;
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION alert_remove_notice(text, uuid, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alert_remove_notice(text, uuid, text, uuid, text) TO PUBLIC;
