-- 0180 — two facts on the person: has signed in, has a confirmed device (issue 673).
--
-- The columns only, in a file of their own, on purpose. ALTER TABLE takes an
-- ACCESS EXCLUSIVE lock on `teammate` until its transaction commits, and nearly
-- every request reads `teammate` (the session lookup, the workers). Adding two
-- nullable columns is instant; what follows them (the back-fill, the removal of
-- rows, the view, the rollup rebuild: 0181 and 0182) is not, and must not run
-- under that lock. A migration file is one transaction, so they are separate
-- files.
--
-- What the facts mean and who writes them: 0181's header and
-- server/auth/first-use.ts. Until 0181 runs nothing reads them.

ALTER TABLE teammate
  ADD COLUMN signed_in_at timestamptz,
  ADD COLUMN device_confirmed_at timestamptz;

COMMENT ON COLUMN teammate.signed_in_at IS
  'When this person first signed in to TokenScope; NULL = never. Per-person side effects apply only to people with a value: inbox items addressed to the person, and the per-person notification workers (untagged backlog, reconciliation gap, velocity). Any count of people who USE the product must filter on it. Set once by server/auth/first-use.ts; back-filled by 0181.';
COMMENT ON COLUMN teammate.device_confirmed_at IS
  'When this person first had a confirmed device; NULL = never. With signed_in_at it decides whether the person breaks their usage down (taggable rest-of-day rows). Set once by server/auth/first-use.ts; back-filled by 0181.';

-- The people who use the product are the small set. Workers and counts select them.
CREATE INDEX teammate_signed_in_at_idx ON teammate (signed_in_at) WHERE signed_in_at IS NOT NULL;
