-- 0184 — the directory roster: one bulk read of the directory a day (issue 674,
-- rule P7 of docs/design/ideas/m365-copilot-credits/performance.md).
--
-- Placing a person in a Business Unit took one directory call for the person
-- and one for every manager above them, up to twelve. At 14,000 people a full
-- cycle is tens of hours of calls. The directory can be read whole, as a paged
-- list with each person's manager, in far fewer calls. This table holds that
-- read; the placement workers take a person's record and walk the manager
-- chain from it, with the same decision code as before
-- (server/reconciliation/region-derivation.ts).
--
-- ONLY WHAT PLACEMENT USES. Who the person is (id, mail, sign-in name, display
-- name), the attributes the placement rules match on, the cost-centre code,
-- and the direct manager. Nothing else of the directory record is kept.
--
-- REPLACED AS A WHOLE, in one transaction, by a read that completed. A read
-- that fails (a throttle, an outage) changes nothing: yesterday's roster
-- stays, and directory_roster_read says when the last attempt failed and why.
--
-- Not a person table: a row here is not a teammate and gives nobody access.
-- Guests are kept (a manager chain can pass through one) and marked, so a
-- reader refuses them as a person exactly as the per-person lookups do.

CREATE TABLE directory_roster (
  oid text PRIMARY KEY,
  -- Lower-cased, as the per-person lookups return them. Either may be absent.
  mail text,
  upn text,
  display_name text NOT NULL,
  guest boolean NOT NULL DEFAULT false,
  department text,
  company_name text,
  country text,
  office_location text,
  state text,
  cost_center text,
  -- The direct manager, as the directory names them. NULL = none (top of chart).
  manager_oid text,
  manager_email text,
  manager_name text
);

-- A person from a provider report is looked up by email: mail or sign-in name.
CREATE INDEX directory_roster_mail_idx ON directory_roster (mail) WHERE mail IS NOT NULL;
CREATE INDEX directory_roster_upn_idx ON directory_roster (upn) WHERE upn IS NOT NULL;

-- One row: the read that filled directory_roster, and the last attempt since.
CREATE TABLE directory_roster_read (
  singleton boolean PRIMARY KEY DEFAULT true,
  -- When the read that filled the roster completed. NULL = never.
  read_at timestamptz,
  users integer NOT NULL DEFAULT 0,
  -- Directory calls that read took.
  pages integer NOT NULL DEFAULT 0,
  -- The last attempt, successful or not, and what went wrong if it failed.
  attempted_at timestamptz,
  attempt_error text,
  CONSTRAINT directory_roster_read_singleton_chk CHECK (singleton)
);

-- Platform-admin only; the worker lane runs as global-finops (see 0140). The
-- same rule as placement_evidence (0160), which holds the same kind of data.
ALTER TABLE directory_roster ENABLE ROW LEVEL SECURITY;
ALTER TABLE directory_roster_read ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON directory_roster FROM PUBLIC;
REVOKE ALL ON directory_roster_read FROM PUBLIC;

CREATE POLICY directory_roster_admin ON directory_roster
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

CREATE POLICY directory_roster_read_admin ON directory_roster_read
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

-- The owed-bill queue is read by address: "what is owed for this person" by the
-- one-at-a-time replay, and "what is owed for these thousand people" by the
-- bulk one (server/reconciliation/placement-bulk.ts). Neither had an index it
-- could use for that.
CREATE INDEX IF NOT EXISTS pending_placement_unplaced_email_idx
  ON pending_placement (lower(identity_email)) WHERE placed_at IS NULL;

COMMENT ON TABLE directory_roster IS
  'The last complete bulk read of the directory (issue 674): one row per directory user with the fields placement uses and the direct manager. Replaced as a whole by each successful read. Platform-admin only.';
COMMENT ON TABLE directory_roster_read IS
  'One row: when the read that filled directory_roster completed, and the last attempt since. Platform-admin only.';
