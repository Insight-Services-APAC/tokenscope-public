-- 0213: reporting lines, spend by manager chain and job function (issue 710, C3).
--
-- Two more ways to group the existing reports: by manager (each manager's whole chain, one level
-- at a time) and by job function. Both read TODAY's directory: the manager chain and job function
-- each person has now. The directory keeps no history of reporting lines and a daily copy of it
-- would be new storage for a view about steering now, so past spend moves with the person.
--
-- WHAT THIS ADDS
--   directory_roster.job_title, .division        the two directory fields a job function may come from
--                                                (department, company, office and cost centre are kept already)
--   reporting_line_setting                       one row: which field is the job function, and when the lines were built
--   reporting_line                               one row per non-guest roster person: parent, name, job function
--   reporting_line_chain                         the closure of reporting_line: (ancestor, descendant, depth), depth 0 = self
--   rebuild_reporting_lines()                    derives both tables from directory_roster in one call
--
-- WHY A CLOSURE TABLE. A manager's whole chain is "everyone below them". Walking it per request
-- at 14,000 people (performance rule P11) is a recursive query on every page load; here it is a
-- join, and the work is done once per roster refresh, in the same transaction that swaps the
-- roster (server/reconciliation/directory-roster.ts), so a reader never sees a roster and chain
-- that disagree. About 14,000 people at depth 12 is under 170,000 rows.
--
-- WHY NEW TABLES, NOT THE ROSTER. directory_roster is platform-admin data (names, mail, licence
-- SKUs). Reports are read by Business Unit owners and regional readers, who get names and spend
-- already; they get no mail address or licence from these tables.
--
-- CYCLES AND GAPS. A manager the roster does not hold, or a guest, is no parent: that person is a
-- top of chart. A loop in the directory (A manages B manages A) is broken by making the people IN
-- the loop tops of chart; whoever reports to one of them keeps their real manager. Every person
-- is then in exactly one tree and a report's groups add up to its total.

ALTER TABLE directory_roster ADD COLUMN job_title text, ADD COLUMN division text;
ALTER TABLE directory_roster_pending ADD COLUMN job_title text, ADD COLUMN division text;
-- A read in progress was started without asking for these fields and its next-page link keeps
-- that request. Drop it, so the next run starts a read that includes them (as mig 0197 did).
DELETE FROM directory_roster_pending;
UPDATE directory_roster_read SET pending_next_link = NULL, pending_started_at = NULL,
       pending_pages = 0, pending_users = 0, pending_ms = 0;

CREATE TABLE reporting_line_setting (
  singleton boolean PRIMARY KEY DEFAULT true,
  -- The roster column the job function is read from. Admin setting; the allowed list is the CHECK.
  job_function_field text NOT NULL DEFAULT 'job_title',
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES teammate(id),
  -- When reporting_line was last derived, and how many people it holds. NULL = never.
  built_at timestamptz,
  people integer NOT NULL DEFAULT 0,
  CONSTRAINT reporting_line_setting_singleton_chk CHECK (singleton),
  CONSTRAINT reporting_line_setting_field_chk CHECK (
    job_function_field IN ('job_title', 'department', 'division', 'company_name', 'office_location', 'cost_center'))
);
INSERT INTO reporting_line_setting (singleton) VALUES (true);

CREATE TABLE reporting_line (
  oid text PRIMARY KEY,
  -- The direct manager when the roster holds them as a person; NULL = top of chart.
  parent_oid text,
  display_name text NOT NULL,
  -- Trimmed value of the chosen directory field; NULL = no job function.
  job_function text
);
CREATE INDEX reporting_line_parent_idx ON reporting_line (parent_oid);
CREATE INDEX reporting_line_job_function_idx ON reporting_line (job_function) WHERE job_function IS NOT NULL;

CREATE TABLE reporting_line_chain (
  ancestor_oid text NOT NULL,
  descendant_oid text NOT NULL,
  depth smallint NOT NULL,
  PRIMARY KEY (ancestor_oid, descendant_oid)
);
-- "Who is above this person": the report joins from a person to every ancestor.
CREATE INDEX reporting_line_chain_descendant_idx ON reporting_line_chain (descendant_oid, ancestor_oid);

CREATE OR REPLACE FUNCTION rebuild_reporting_lines() RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  field text;
  n integer;
BEGIN
  -- why(invariant): the setting row is locked before the field is read and before any chain row is touched, the same order as the setting save, so the two writers cannot deadlock.
  SELECT s.job_function_field INTO field FROM reporting_line_setting s WHERE s.singleton FOR UPDATE;
  field := COALESCE(field, 'job_title');

  DELETE FROM reporting_line_chain;
  DELETE FROM reporting_line;

  INSERT INTO reporting_line (oid, parent_oid, display_name, job_function)
  SELECT r.oid,
         CASE WHEN r.manager_oid IS DISTINCT FROM r.oid THEN r.manager_oid END,
         r.display_name,
         NULLIF(btrim(CASE field
           WHEN 'job_title' THEN r.job_title
           WHEN 'department' THEN r.department
           WHEN 'division' THEN r.division
           WHEN 'company_name' THEN r.company_name
           WHEN 'office_location' THEN r.office_location
           WHEN 'cost_center' THEN r.cost_center
         END), '')
    FROM directory_roster r
   WHERE NOT r.guest;

  -- A manager who is not a person in the roster (a guest, or absent) is no parent.
  UPDATE reporting_line c SET parent_oid = NULL
   WHERE c.parent_oid IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM reporting_line p WHERE p.oid = c.parent_oid);

  -- A loop (A manages B, B manages A) has no top of chart. Find the people in a loop and only them:
  -- everyone reachable from a top of chart is fine, and of the rest each walks its manager links
  -- until it meets itself (a loop member) or the end of its chain (someone who merely sits under a
  -- loop). Loop members become tops of chart; whoever reports to them keeps their real manager.
  WITH RECURSIVE reach AS (
    SELECT oid FROM reporting_line WHERE parent_oid IS NULL
    UNION
    SELECT c.oid FROM reporting_line c JOIN reach ON c.parent_oid = reach.oid
  ),
  walk AS (
    SELECT l.oid AS start_oid, l.parent_oid AS cur
      FROM reporting_line l
     WHERE NOT EXISTS (SELECT 1 FROM reach r WHERE r.oid = l.oid)
    UNION
    SELECT w.start_oid, p.parent_oid
      FROM walk w JOIN reporting_line p ON p.oid = w.cur
     WHERE p.parent_oid IS NOT NULL
  )
  UPDATE reporting_line SET parent_oid = NULL
   WHERE oid IN (SELECT start_oid FROM walk WHERE cur = start_oid);

  -- The closure has no depth cap: after the repair above the links are a forest, so the walk ends
  -- at each top of chart, and a chain of any depth is whole (a cap would drop deeper ancestors).
  WITH RECURSIVE up AS (
    SELECT oid AS descendant_oid, oid AS ancestor_oid, 0 AS depth FROM reporting_line
    UNION ALL
    SELECT up.descendant_oid, p.parent_oid, up.depth + 1
      FROM up JOIN reporting_line p ON p.oid = up.ancestor_oid
     WHERE p.parent_oid IS NOT NULL
  )
  INSERT INTO reporting_line_chain (ancestor_oid, descendant_oid, depth)
  -- smallint holds a chain of 32767 links; a directory chain that deep is not possible in practice.
  SELECT ancestor_oid, descendant_oid, depth::smallint FROM up;

  SELECT count(*)::integer INTO n FROM reporting_line;
  UPDATE reporting_line_setting SET built_at = now(), people = n WHERE singleton;
  RETURN n;
END;
$$;

-- Reports are read by every report reader; only the roster refresh and the setting write them.
ALTER TABLE reporting_line_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting_line ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting_line_chain ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON reporting_line_setting, reporting_line, reporting_line_chain FROM PUBLIC;
CREATE POLICY reporting_line_setting_read ON reporting_line_setting FOR SELECT USING (true);
CREATE POLICY reporting_line_read ON reporting_line FOR SELECT USING (true);
CREATE POLICY reporting_line_chain_read ON reporting_line_chain FOR SELECT USING (true);
CREATE POLICY reporting_line_setting_write ON reporting_line_setting FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));
CREATE POLICY reporting_line_write ON reporting_line FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));
CREATE POLICY reporting_line_chain_write ON reporting_line_chain FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

-- An upgrade has a roster already: derive the lines from it now (the manager chain at once; the
-- job function once the next roster read has stored the field).
SELECT rebuild_reporting_lines();

COMMENT ON TABLE reporting_line IS
  'Today''s reporting lines (issue 710): one row per non-guest roster person with the manager that is in the roster and the job function. Derived from directory_roster by rebuild_reporting_lines(), in the roster refresh transaction. Readable by every report reader; carries no mail address or licence.';
COMMENT ON TABLE reporting_line_chain IS
  'Closure of reporting_line (issue 710): (ancestor, descendant, depth), depth 0 = the person themselves. A manager''s whole chain is one join.';
COMMENT ON TABLE reporting_line_setting IS
  'One row (issue 710): which roster field is the job function, and when reporting_line was last built.';
