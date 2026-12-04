-- 0214: which unmatched oids are guests (issue 858).
--
-- reporting_line holds no guest, so a guest who has spend matched nothing and was reported as "not in the
-- directory", which is false: the directory holds them. This table keeps only the oids of the roster's
-- guests (no name, mail or licence), so a report can name that reason without reading directory_roster,
-- which is platform-admin data.
--
-- It is filled by the same call that fills reporting_line, in the same transaction: the existing function
-- is kept under a new name and the public name now runs it, then rewrites this table.

CREATE TABLE reporting_line_guest (
  oid text PRIMARY KEY
);

ALTER FUNCTION rebuild_reporting_lines() RENAME TO rebuild_reporting_lines_core;

CREATE OR REPLACE FUNCTION rebuild_reporting_lines() RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  n integer;
BEGIN
  n := rebuild_reporting_lines_core();
  DELETE FROM reporting_line_guest;
  INSERT INTO reporting_line_guest (oid) SELECT r.oid FROM directory_roster r WHERE r.guest;
  RETURN n;
END;
$$;

-- Row-level security stays off: an ENABLEd but un-FORCEd table makes the startup gate refuse a cut-over install (drizzle/rls-binding.ts bindingHazards), and the rollout owns RLS state (docs/design/rls-enforcement.md).
REVOKE ALL ON reporting_line_guest FROM PUBLIC;

SELECT rebuild_reporting_lines();

COMMENT ON TABLE reporting_line_guest IS
  'Oids of the roster''s guest accounts (issue 858), derived with reporting_line by rebuild_reporting_lines(). Lets a report say "guest account" without reading directory_roster.';
