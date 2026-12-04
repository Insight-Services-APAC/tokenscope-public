-- A directory read that continues across runs (issue 705).
--
-- On dev the bulk read of the directory (mig 0184) timed out: a large tenant does not fit in
-- the 120 s a worker run may spend on it. A read now keeps its place instead of starting over:
-- the pages read so far wait in directory_roster_pending, with the link of the next page, and
-- the next run continues from there. The roster itself is still replaced only by a read that
-- reached the end, in one transaction, so a read in progress is never the directory.
--
-- WHO TOUCHES WHAT: the placement workers only (placement-sync, region-reenrichment), through
-- server/reconciliation/directory-roster.ts. Platform admins may read both tables.

CREATE TABLE directory_roster_pending (LIKE directory_roster INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
-- One row a person: the same person twice means the pages shifted under the read.
ALTER TABLE directory_roster_pending ADD PRIMARY KEY (oid);

ALTER TABLE directory_roster_read
  -- People a page the next read that starts asks for. Halved (to no fewer than 100) after a
  -- page timed out with time left: a slow page is made smaller before any limit is raised.
  ADD COLUMN page_size integer NOT NULL DEFAULT 999,
  -- The read in progress: the link it continues from, when it started, and how far it got.
  -- NULL link = none in progress (directory_roster_pending is then empty).
  ADD COLUMN pending_next_link text,
  ADD COLUMN pending_started_at timestamptz,
  ADD COLUMN pending_pages integer NOT NULL DEFAULT 0,
  ADD COLUMN pending_users integer NOT NULL DEFAULT 0,
  -- Time spent reading so far, over every run that read a part of it.
  ADD COLUMN pending_ms bigint NOT NULL DEFAULT 0,
  -- One reader at a time: a run reading the directory holds this until it is done (or the
  -- moment passes, if it died). Another run does not read while it is held.
  ADD COLUMN reading_until timestamptz,
  ADD CONSTRAINT directory_roster_read_page_size_chk CHECK (page_size BETWEEN 100 AND 999);

ALTER TABLE directory_roster_pending ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON directory_roster_pending FROM PUBLIC;

CREATE POLICY directory_roster_pending_admin ON directory_roster_pending
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE directory_roster_pending IS
  'A bulk read of the directory still in progress (issue 705): the pages read so far, continued by the next worker run from directory_roster_read.pending_next_link. Never read as the roster. Platform-admin only.';

-- The claim's owner: a run writes the read in progress only while it still holds the claim it
-- took (a run that paused past reading_until must not write over the run that took over).
ALTER TABLE directory_roster_read ADD COLUMN reading_by uuid;
