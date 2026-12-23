-- 0268: FinOps access becomes a report access grant and the finops role goes away
-- (docs/design/ideas/finops-advisory/SPEC.md F5).
--
-- A person holds one role, so a Manager could not also be FinOps. The grant sits beside
-- 'operational' and 'finance' (0129) and is held on top of any role.
--
-- WHO MOVES. Every teammate whose role is finops, inactive and provisional ones included, so
-- nobody keeps a value the code no longer knows. Each becomes a Developer and gets a finops grant
-- with no end date. An inactive or provisional person still cannot sign in, so their grant opens
-- nothing until they can, as their role did. granted_by is NULL: the system granted it (0129's
-- rule), and Settings, Report access shows that. Each person gets two audit_event rows from
-- actor_system 'migration:0268', one for the grant and one for the role.
--
-- EXISTING GRANTS STAY. A holder who already has an operational or finance grant keeps it with its
-- own end date and granted_by. finops opens all they open, so nothing narrows today, and revoking
-- finops later leaves the person exactly the grants an Admin gave them.
--
-- ONE STATEMENT moves the role and writes the grant, so no holder can lose one without gaining the
-- other. The CHECK on teammate goes in first, NOT VALID, and its lock is held to the end of this
-- transaction: a revision still serving cannot store the role in between.
--
-- SAFE TO RUN AGAIN. A second run finds no holder and writes no grant and no audit row. A grant an
-- Admin has since revoked is not brought back.
--
-- WHILE THE OLD REVISION STILL SERVES. It reads the role from this table on every request, so a
-- former holder is a Developer there at once: no FinOps menu, a 403 on FinOps routes, their own
-- region's report. It ignores a permission it does not know. The new revision opens the area from
-- the grant with no new sign-in, because no session carries the role. Choosing the FinOps role on
-- the old revision's people screen fails on the CHECK.
--
-- THE SWITCH GOES. finops.named_people is read by nothing now. Its row is deleted; one written back
-- by a revision still serving is ignored. An old revision with no row hides names, its default.
--
-- ROLLBACK. House convention: no down-migration. An older image runs against this schema with the
-- FinOps area open to Admins only, until these CHECKs are put back and people are given the role.

ALTER TABLE teammate DROP CONSTRAINT IF EXISTS teammate_role_not_finops_check;
ALTER TABLE teammate
  ADD CONSTRAINT teammate_role_not_finops_check CHECK (role <> 'finops') NOT VALID;

ALTER TABLE report_access_grant
  DROP CONSTRAINT IF EXISTS report_access_grant_permission_check;
ALTER TABLE report_access_grant
  ADD CONSTRAINT report_access_grant_permission_check
  CHECK (permission IN ('operational', 'finance', 'finops'));

WITH moved AS (
  UPDATE teammate SET role = 'developer'
   WHERE role = 'finops'
  RETURNING id, email, region_id
),
granted AS (
  INSERT INTO report_access_grant (teammate_id, permission, granted_by)
  SELECT id, 'finops', NULL FROM moved
  ON CONFLICT (teammate_id, permission) WHERE revoked_at IS NULL DO NOTHING
  RETURNING teammate_id
)
INSERT INTO audit_event (event_type, actor_system, subject_kind, subject_id, payload)
SELECT 'teammate-role-changed', 'migration:0268', 'teammate', m.id,
       jsonb_build_object(
         'migration', '0268_finops_report_grant',
         'previousRole', 'finops',
         'newRole', 'developer',
         'targetEmail', m.email,
         'regionId', m.region_id,
         'sessionsRevoked', false
       )
  FROM moved m
UNION ALL
SELECT 'report-access-granted', 'migration:0268', 'teammate', m.id,
       jsonb_build_object(
         'migration', '0268_finops_report_grant',
         'before', NULL,
         'after', jsonb_build_object('permission', 'finops', 'expires_at', NULL, 'teammate_email', m.email),
         'context', jsonb_build_object('teammate_id', m.id)
       )
  FROM granted g
  JOIN moved m ON m.id = g.teammate_id;

ALTER TABLE teammate VALIDATE CONSTRAINT teammate_role_not_finops_check;

DELETE FROM governance_setting WHERE key = 'finops.named_people';
