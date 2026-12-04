-- Opt-in email for alerts (issue 693, spec §4; plan build-plan.md §2.2, step 6).
--
-- Nobody gets an email they did not ask for: no row in alert_mail_preference means everything
-- off. Email is absent from the product unless the deployment configures a route
-- (NUXT_MAIL_ROUTE=acs), and nothing here is read until it does.
--
-- WHO TOUCHES WHAT
--   alert_mail_preference  the person's own row, from their settings (request lane; a self
--                          policy, and the route filters on the session's teammate too), and
--                          the signed stop link (no session) through alert_mail_stop() only.
--   alert_mail_outbox      the alert-mail worker only (the worker lane): one row per email.
--   alert_mail_summary     the alert-mail worker only: what the last summary said, so the next
--                          one is sent only when something is new.

CREATE TABLE alert_mail_preference (
  teammate_id  uuid PRIMARY KEY REFERENCES teammate(id) ON DELETE CASCADE,
  -- One summary of what needs the person, sent only when something is new since the last.
  summary      text NOT NULL DEFAULT 'off' CHECK (summary IN ('off', 'daily', 'weekly')),
  -- When the summary was last turned on: a stop link names it, so a link from an earlier
  -- opt-in cannot turn off a later one (review, 19 Nov).
  summary_since timestamptz,
  -- "At once" choices (shared/alerts/mail.ts AT_ONCE_CHOICES): one email per new thing, at
  -- most five a day.
  at_once      text[] NOT NULL DEFAULT '{}',
  -- When each at-once choice was turned on ({"over-budget": "<instant>"}): only things that
  -- happen after that are emailed at once, so opting in never sends a backlog; and a stop link
  -- names the instant, so it stops only the opt-in it was sent under.
  at_once_since jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- When the product offered email to this person (the one line under a list, spec §4): it
  -- is offered once.
  offered_at   timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alert_mail_outbox (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teammate_id      uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  -- 'at-once' (one condition's episode) or 'summary' (one period).
  mail             text NOT NULL CHECK (mail IN ('at-once', 'summary')),
  -- at-once: the episode it is about; summary: NULL.
  alert_condition_id uuid REFERENCES alert_condition(id) ON DELETE CASCADE,
  -- at-once: the UTC day it counts against the five-a-day cap; summary: the period it covers
  -- ('2026-11-19' daily, '2026-W47' weekly).
  period           text NOT NULL,
  subject          text NOT NULL,
  body_text        text NOT NULL,
  body_html        text NOT NULL,
  -- The setting its stop link turns off ('summary' or an at-once choice), and that signed link,
  -- which also goes in the List-Unsubscribe header.
  stop_what        text NOT NULL,
  unsubscribe_url  text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A sender leases a row (claimed_until) before handing it to the route, so two runs at once
  -- cannot both send it, and a run that dies lets the lease lapse and the row go again (so a run
  -- that dies AFTER the route accepted, before sent_at is written, sends it twice: at least once,
  -- like mail itself). A failed hand-over counts an attempt and waits 15 minutes before the next;
  -- after three the row is given up on (failed_at).
  claimed_until    timestamptz,
  attempts         int NOT NULL DEFAULT 0,
  sent_at          timestamptz,
  failed_at        timestamptz,
  last_error       text,
  -- The route's message id (ACS operation id), for support. sent_at is when the route ACCEPTED
  -- the mail (ACS answers 202); delivery after that is the route's.
  message_id       text,
  -- summary: the episodes it listed, recorded as the person's last summary once it is accepted.
  summary_things   text[],
  CONSTRAINT alert_mail_outbox_shape CHECK (
    (mail = 'at-once' AND alert_condition_id IS NOT NULL) OR (mail = 'summary' AND alert_condition_id IS NULL))
);
-- One email per person per episode, and one summary per person per period: a second worker
-- run, or two at once, cannot send the same thing twice (review M8).
CREATE UNIQUE INDEX alert_mail_outbox_at_once ON alert_mail_outbox (teammate_id, alert_condition_id) WHERE mail = 'at-once';
CREATE UNIQUE INDEX alert_mail_outbox_summary ON alert_mail_outbox (teammate_id, period) WHERE mail = 'summary';
CREATE INDEX alert_mail_outbox_pending ON alert_mail_outbox (created_at) WHERE sent_at IS NULL AND failed_at IS NULL;
CREATE INDEX alert_mail_outbox_today ON alert_mail_outbox (teammate_id, period) WHERE mail = 'at-once';

CREATE TABLE alert_mail_summary (
  teammate_id  uuid PRIMARY KEY REFERENCES teammate(id) ON DELETE CASCADE,
  -- The episodes the last summary listed (alert_condition ids), so "new" is any open episode not
  -- in it: a thing that cleared and came back is new again.
  things       text[] NOT NULL DEFAULT '{}',
  sent_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE alert_mail_preference ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_mail_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_mail_summary ENABLE ROW LEVEL SECURITY;
CREATE POLICY alert_mail_preference_self ON alert_mail_preference
  USING (teammate_id::text = current_setting('app.user_teammate_id', true))
  WITH CHECK (teammate_id::text = current_setting('app.user_teammate_id', true));
-- The worker lane (server/db/worker-db.ts: app.user_role = 'global-finops') reads everyone's
-- preferences to know who opted in, and owns the outbox and the summary record; so that it still
-- works once the app connects as the non-owner role (review, 19 Nov). A platform admin's request
-- carries the same role word; no request route reads these tables except the person's own row.
CREATE POLICY alert_mail_preference_worker ON alert_mail_preference FOR SELECT
  USING (current_setting('app.user_role', true) = 'global-finops');
CREATE POLICY alert_mail_outbox_worker ON alert_mail_outbox
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');
CREATE POLICY alert_mail_summary_worker ON alert_mail_summary
  USING (current_setting('app.user_role', true) = 'global-finops')
  WITH CHECK (current_setting('app.user_role', true) = 'global-finops');
-- Sending checks a queued at-once email's thing is still open (server/alerts/mail/run.ts):
-- through this definer function, so no session reads alert_condition directly.
CREATE OR REPLACE FUNCTION alert_conditions_open(p_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.id FROM public.alert_condition c WHERE c.id = ANY (p_ids) AND c.cleared_at IS NULL
$$;
REVOKE ALL ON FUNCTION alert_conditions_open(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alert_conditions_open(uuid[]) TO PUBLIC;

-- The signed stop link turns one setting off for one person, with no session (the link is the
-- credential: server/alerts/mail/stop-link.ts verifies its signature before calling this). It
-- carries the instant that setting was turned on; a link from an earlier opt-in changes nothing
-- (review, 19 Nov: an old forwarded link must not undo a later choice). 'summary' turns the
-- summary off; any other value removes that at-once choice. Idempotent. Returns whether it changed.
CREATE OR REPLACE FUNCTION alert_mail_stop(p_teammate uuid, p_what text, p_since timestamptz)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH done AS (
    UPDATE public.alert_mail_preference
       SET summary = CASE WHEN p_what = 'summary' THEN 'off' ELSE summary END,
           summary_since = CASE WHEN p_what = 'summary' THEN NULL ELSE summary_since END,
           at_once = CASE WHEN p_what = 'summary' THEN at_once ELSE array_remove(at_once, p_what) END,
           at_once_since = CASE WHEN p_what = 'summary' THEN at_once_since ELSE at_once_since - p_what END,
           updated_at = now()
     WHERE teammate_id = p_teammate
       -- Within a millisecond: the link carries the instant as JavaScript read it (no microseconds).
       AND CASE WHEN p_what = 'summary'
                THEN summary <> 'off' AND abs(extract(epoch FROM summary_since - p_since)) < 0.001
                ELSE p_what = ANY (at_once) AND abs(extract(epoch FROM (at_once_since->>p_what)::timestamptz - p_since)) < 0.001 END
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM done)
$$;
REVOKE ALL ON FUNCTION alert_mail_stop(uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alert_mail_stop(uuid, text, timestamptz) TO PUBLIC;
