-- 0198: Count everyone, the tables (issue 676).
--
-- docs/design/ideas/count-everyone/spec.md, sections 3, 4 and 7. Where a
-- person's usage goes, highest first: their own choice (a tag, or "not on a
-- project"), their own default project, a manager's assignment, else "not
-- broken down yet". This migration holds the records; 0199 resolves them into
-- one effective row per person, tool and date range, and 0200 reads them.
--
-- Usage lens only: nothing here is read by a bill, chargeback homing or a
-- Business Unit total. Days are UTC calendar days (docs/design/clock-and-day-boundary.md).

-- ── The tools an "all tools" choice covers ──────────────────────────────────
-- The overlap guard below is a real exclusion constraint, which compares one
-- tool at a time, so "all tools" is written as one claim per tool in this
-- list. A tool added later is added here, and the trigger in 0199 extends
-- every all-tools claim to it. Resolution itself never reads this list: an
-- all-tools assignment applies to any tool usage arrives with ('*', 0199).
CREATE TABLE usage_tool (
  tool text PRIMARY KEY,
  added_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO usage_tool (tool) VALUES
  ('claude-code'), ('claude-ai'), ('claude-cowork'), ('claude-office'), ('claude-chrome'),
  ('claude-design'), ('claude-slack'), ('claude-other'),
  ('copilot-cli'), ('copilot-app'), ('copilot-agent');
-- And every tool the usage already carries, so nothing in the data is missing.
INSERT INTO usage_tool (tool)
SELECT DISTINCT tool FROM usage_rollup_daily WHERE tool IS NOT NULL AND tool <> ''
ON CONFLICT DO NOTHING;

-- ── Assignments ─────────────────────────────────────────────────────────────
CREATE TABLE usage_assignment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- waiting: a project's manager must accept before anything moves.
  -- active: in force (its days may still be in the future or the past).
  -- declined / lapsed (30 days unanswered) / deleted: nothing moves; kept for
  -- the audit trail and the person's notice.
  status text NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'active', 'declined', 'lapsed', 'deleted')),
  created_by uuid NOT NULL REFERENCES teammate(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- A change to an accepted assignment that needs acceptance again (more
  -- people, days or tools, other percentages) waits as a row of its own: the
  -- whole assignment as it would be, status 'waiting', naming the assignment it
  -- would replace. The accepted one stays in force and keeps counting meanwhile
  -- (spec section 4: "Nothing moves until every project that needs to accept
  -- has accepted"). Accepted: its content is written onto the assignment and
  -- this row is removed. Declined, lapsed or withdrawn: only this row ends.
  -- It has no members and is never a candidate; it does hold claims, in its
  -- assignment's group (usage_assignment_claim), so nobody takes the days it
  -- asks for while it waits.
  replaces_id uuid REFERENCES usage_assignment(id) ON DELETE CASCADE,
  from_day date NOT NULL,
  -- NULL = open. An open assignment asks its assigner to confirm it every 90 days.
  to_day date,
  -- NULL = every tool, including tools connected later.
  tools text[],
  -- Kind of work, used only where a row carries none (spec 3a rule 4).
  activity text,
  note text,
  -- Acceptance (spec section 4, "Over the project"). A widening edit clears it.
  accepted_by uuid REFERENCES teammate(id),
  accepted_at timestamptz,
  decided_by uuid REFERENCES teammate(id),
  decided_at timestamptz,
  lapse_at timestamptz,
  -- Timers the assignments worker keeps (none expire anything elsewhere).
  confirm_due date,
  end_notice_sent_at timestamptz,
  -- The end day the last end notice was for: the assignment's own last day, or
  -- the end day of one of its projects when that comes first. A different day
  -- (the end moved, or a second project of a split ends later) is told again.
  end_notice_day date,
  -- Every saved change raises it; the rollup marker and the person's notice
  -- carry it, so a notice can say "changed" without being sent again.
  version int NOT NULL DEFAULT 1,
  CONSTRAINT usage_assignment_period_chk CHECK (to_day IS NULL OR to_day >= from_day),
  CONSTRAINT usage_assignment_tools_chk CHECK (tools IS NULL OR cardinality(tools) > 0)
);
CREATE INDEX usage_assignment_status_idx ON usage_assignment (status);
CREATE INDEX usage_assignment_created_by_idx ON usage_assignment (created_by);
-- One waiting change per assignment: a newer edit replaces it.
CREATE UNIQUE INDEX usage_assignment_one_change_uq ON usage_assignment (replaces_id)
  WHERE replaces_id IS NOT NULL AND status = 'waiting';

-- One project (pct 100), or a split of two to five whole percents adding to 100.
CREATE TABLE usage_assignment_share (
  assignment_id uuid NOT NULL REFERENCES usage_assignment(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES project(id),
  pct int NOT NULL CHECK (pct BETWEEN 1 AND 100),
  -- Each project that needs to accept does so separately; all or nothing.
  accepted_by uuid REFERENCES teammate(id),
  accepted_at timestamptz,
  PRIMARY KEY (assignment_id, project_id)
);
CREATE INDEX usage_assignment_share_project_idx ON usage_assignment_share (project_id);

-- Who it was made for: named people and/or whole units (sub-units included).
CREATE TABLE usage_assignment_target (
  assignment_id uuid NOT NULL REFERENCES usage_assignment(id) ON DELETE CASCADE,
  teammate_id uuid REFERENCES teammate(id),
  org_unit_id uuid REFERENCES org_unit(id),
  CONSTRAINT usage_assignment_target_one_chk CHECK ((teammate_id IS NULL) <> (org_unit_id IS NULL))
);
CREATE UNIQUE INDEX usage_assignment_target_person_uq
  ON usage_assignment_target (assignment_id, teammate_id) WHERE teammate_id IS NOT NULL;
CREATE UNIQUE INDEX usage_assignment_target_unit_uq
  ON usage_assignment_target (assignment_id, org_unit_id) WHERE org_unit_id IS NOT NULL;
CREATE INDEX usage_assignment_target_unit_idx ON usage_assignment_target (org_unit_id);

-- Who it covers, person by person, each with their own days inside it. For a
-- unit: the people in it when saved from the assignment's start, joiners from
-- their join day, leavers until the day before they move. This is the only
-- placement history the feature keeps, and it only runs forward: a
-- reorganisation never rewrites a past month (spec section 4).
CREATE TABLE usage_assignment_member (
  assignment_id uuid NOT NULL REFERENCES usage_assignment(id) ON DELETE CASCADE,
  teammate_id uuid NOT NULL REFERENCES teammate(id),
  -- NULL = named in the assignment; else the targeted unit that brings them in.
  via_unit_id uuid REFERENCES org_unit(id),
  -- Precedence: a named person (1000) beats any unit; a nearer unit (deeper
  -- path) beats one further up. Kept current when a unit moves (0199).
  rank int NOT NULL,
  from_day date NOT NULL,
  to_day date,
  CONSTRAINT usage_assignment_member_period_chk CHECK (to_day IS NULL OR to_day >= from_day)
);
-- One row per way in and start day. The way in is part of the key: a person
-- named in an assignment that also targets their unit, or sitting under two of
-- its units, has a row for each, so losing one way in leaves the others.
CREATE UNIQUE INDEX usage_assignment_member_uq ON usage_assignment_member (
  assignment_id, teammate_id,
  COALESCE(via_unit_id, '00000000-0000-0000-0000-000000000000'::uuid),
  from_day
);
CREATE INDEX usage_assignment_member_person_idx ON usage_assignment_member (teammate_id);
CREATE INDEX usage_assignment_member_unit_idx ON usage_assignment_member (via_unit_id) WHERE via_unit_id IS NOT NULL;

-- "Leave this assignment": the person takes all their usage off it, past and
-- future, except days frozen on an ended project and days below the retention
-- floor (both kept by the resolver, 0199).
CREATE TABLE usage_assignment_leave (
  assignment_id uuid NOT NULL REFERENCES usage_assignment(id) ON DELETE CASCADE,
  teammate_id uuid NOT NULL REFERENCES teammate(id),
  left_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assignment_id, teammate_id)
);

-- The overlap guard (spec section 4, "Which assignment wins"). Two assignments
-- at the same level (the same named person, or the same unit) that overlap in
-- days and tool cannot both exist, waiting or active. "All tools" is one claim
-- per row of usage_tool. Under two concurrent saves the second fails with
-- 23P01, which the route turns into "already covered by ...".
CREATE TABLE usage_assignment_claim (
  assignment_id uuid NOT NULL REFERENCES usage_assignment(id) ON DELETE CASCADE,
  target_key text NOT NULL,   -- 'p:<teammate id>' or 'u:<org unit id>'
  tool text NOT NULL,
  period daterange NOT NULL,
  -- The assignment, or for a waiting change the assignment it would replace:
  -- the two never collide with each other, and each collides with everyone else.
  group_id uuid NOT NULL,
  CONSTRAINT usage_assignment_claim_no_overlap
    EXCLUDE USING gist (target_key WITH =, tool WITH =, period WITH &&, group_id WITH <>)
);
CREATE INDEX usage_assignment_claim_assignment_idx ON usage_assignment_claim (assignment_id);

-- ── The person's own default project ────────────────────────────────────────
-- From the day it is saved, never backwards; per person, optionally per tool
-- ('*' = every tool without a tool-specific default). A change ends the
-- current one the day before (or replaces it if it started today).
CREATE TABLE person_default_project (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teammate_id uuid NOT NULL REFERENCES teammate(id),
  tool text NOT NULL DEFAULT '*',
  from_day date NOT NULL,
  to_day date,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT person_default_project_period_chk CHECK (to_day IS NULL OR to_day >= from_day),
  CONSTRAINT person_default_project_no_overlap
    EXCLUDE USING gist (teammate_id WITH =, tool WITH =,
                        daterange(from_day, to_day, '[]') WITH &&)
);
CREATE TABLE person_default_share (
  default_id uuid NOT NULL REFERENCES person_default_project(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES project(id),
  pct int NOT NULL CHECK (pct BETWEEN 1 AND 100),
  PRIMARY KEY (default_id, project_id)
);

-- ── The effective rows: the answer after precedence ─────────────────────────
-- One row per person, tool slot and date range saying which project(s) apply
-- and why. Written only by usage_resolve_person (0199), in the transaction of
-- the change that caused it. tool '*' = any tool with no row of its own.
-- shares: [{"p": project id, "pct": percent, "src": the assignment or default
--           it came from, "b": 'assigned' | 'own-default', "act": kind of work
--           (optional)}], percents adding to at most 100; any remainder is
-- "not broken down yet". Basis and kind of work ride each share: after a
-- freeze (0199) one row can hold an old assignment's share on an ended project
-- beside the shares of whatever wins now, fitted into the rest, which is why a
-- percent here need not be whole. A project's end is never stored here: the
-- resolved view (0200) reads the current end, so shortening a project
-- shortens what it receives.
CREATE TABLE usage_effective (
  teammate_id uuid NOT NULL REFERENCES teammate(id),
  tool text NOT NULL,
  period daterange NOT NULL,
  -- The source that wins these days now (an assignment or a default), or the
  -- first frozen share's when nothing does; for the person's notice. What the
  -- usage counts towards is read from the shares, never from these two.
  basis text NOT NULL CHECK (basis IN ('own-default', 'assigned')),
  source_id uuid NOT NULL,
  -- Never empty: the resolved view (0200) reads "no row" as nothing applies and
  -- a row as its shares plus what they leave, so a row with no share would be
  -- money in neither. The resolver cannot write one (a kept segment holds the
  -- share that ended on its last day; a winner has at least one share).
  shares jsonb NOT NULL
    CHECK (CASE WHEN jsonb_typeof(shares) = 'array' THEN jsonb_array_length(shares) > 0 ELSE FALSE END),
  CONSTRAINT usage_effective_no_overlap
    EXCLUDE USING gist (teammate_id WITH =, tool WITH =, period WITH &&)
);

-- ── How a row got its project (spec section 3, "Basis") ─────────────────────
-- Written where the project is written, from this release on. NULL = written
-- before it ("tagged before <release date>"); nothing is guessed.
ALTER TABLE attribution_record ADD COLUMN project_basis text
  CONSTRAINT attribution_record_project_basis_chk
  CHECK (project_basis IN ('person-tag', 'repo-claim', 'session-fallback', 'person-none', 'dropped-by-gate'));
ALTER TABLE unaccounted_usage ADD COLUMN project_basis text
  CONSTRAINT unaccounted_usage_project_basis_chk
  CHECK (project_basis IN ('person-tag', 'repo-claim', 'session-fallback', 'person-none', 'dropped-by-gate'));

-- ── The person's own "not on a project" (spec section 3, rung 1) ────────────
-- Two actions say it: "No budget" in the tag dialog and Dismiss ("mine, not
-- project work") in the worklist. Both write 'person-none' on the usage that is
-- there (server/utils/tag-session.ts, tag-unaccounted.ts, worklist-bulk.ts),
-- and no default or assignment places such a row (0200).
--
-- A SESSION is the unit a person decides on, and a project tag carries to the
-- session's later rows through session_assignment (the device reader's
-- fallback). "Not on a project" carries the same way, so the session's decision
-- record has to be able to say it: a dismissal already can (dismissed_at); this
-- flag is "No budget". It excludes a project and a dismissal: a session is on a
-- project, or dismissed, or "not on a project", never two of them.
ALTER TABLE session_assignment ADD COLUMN no_project boolean NOT NULL DEFAULT false;
ALTER TABLE session_assignment DROP CONSTRAINT session_assignment_project_or_activity;
ALTER TABLE session_assignment
  ADD CONSTRAINT session_assignment_project_or_activity
  CHECK (project_id IS NOT NULL OR activity IS NOT NULL OR dismissed_at IS NOT NULL OR no_project);
ALTER TABLE session_assignment
  ADD CONSTRAINT session_assignment_no_project_alone
  CHECK (NOT no_project OR (project_id IS NULL AND dismissed_at IS NULL));

-- The dismissals that exist today become the person's own "not on a project",
-- as a dismissal made from now on is. Nothing counts differently on the day
-- this runs: there is no default and no assignment yet, so these rows are on
-- no project either way, and the rollup needs no rebuild. What it changes is
-- later: an assignment made afterwards does not take usage its owner already
-- said is not project work. (A past "No budget" cannot be told from usage
-- nobody tagged, so it is not guessed.)
UPDATE attribution_record ar
   SET project_basis = 'person-none'
  FROM session_assignment sa
 WHERE sa.dismissed_at IS NOT NULL
   AND ar.teammate_id = sa.teammate_id
   AND ar.project_id IS NULL
   AND (ar.claude_session_id = sa.claude_session_id
        OR (ar.claude_session_id IS NULL AND ar.instance_id::text = sa.claude_session_id));
UPDATE unaccounted_usage
   SET project_basis = 'person-none'
 WHERE dismissed_at IS NOT NULL AND project_id IS NULL;

-- A preview feature that is switched off takes its notices out of every inbox
-- (server/assignments/off.ts): the notices of one kind leave now. Conditions
-- have alert_clear_unseen for this; notices had only their own expiry. Same
-- shape and grant as the alert module's other verbs (migration 0192).
CREATE FUNCTION alert_withdraw_notices(p_kind text)
RETURNS SETOF uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.alert_notice SET gone_at = clock_timestamp()
   WHERE kind = p_kind AND gone_at IS NULL
  RETURNING id
$$;
REVOKE ALL ON FUNCTION alert_withdraw_notices(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alert_withdraw_notices(text) TO PUBLIC;

COMMENT ON TABLE usage_assignment IS
  'A manager''s assignment of people''s usage to a project for a period (issue 676). Usage lens only: never a bill, chargeback or Business Unit total.';
COMMENT ON TABLE usage_effective IS
  'One row per person, tool slot and date range: which project(s) their unbroken-down usage counts towards, after precedence (own default, then named, then nearer unit). Written only by usage_resolve_person (0199).';

-- Row policies as for the other derived usage tables (0186). They are written
-- but do not run for the application connection (decision record 0013): the
-- route handlers enforce who may assign whom, and say so in their tests.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'usage_tool', 'usage_assignment', 'usage_assignment_share', 'usage_assignment_target',
    'usage_assignment_member', 'usage_assignment_leave', 'usage_assignment_claim',
    'person_default_project', 'person_default_share', 'usage_effective'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'))$p$, t || '_admin_only', t);
  END LOOP;
END $$;
