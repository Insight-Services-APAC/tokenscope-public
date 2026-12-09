-- 0240 — how a pursuit ended.
--   project.pursuit_outcome: 'won', 'lost', 'withdrawn' or 'not-decided'. NULL means nobody has
--   said yet. The outcome stays when the type changes (a won pursuit that became billable
--   work still counts as won); the route refuses to SET one on a project that is not a pursuit, and
--   clearing one is allowed on any type. Nothing is backfilled.

ALTER TABLE project ADD COLUMN IF NOT EXISTS pursuit_outcome text;

ALTER TABLE project DROP CONSTRAINT IF EXISTS project_pursuit_outcome_check;
ALTER TABLE project ADD CONSTRAINT project_pursuit_outcome_check
  CHECK (pursuit_outcome IS NULL OR pursuit_outcome IN ('won', 'lost', 'withdrawn', 'not-decided'));
