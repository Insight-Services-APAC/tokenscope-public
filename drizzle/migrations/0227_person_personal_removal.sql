-- 0224: remove the personal fields of long-gone people (P12), step one: the columns it needs.
--
-- A person who never signed in, holds nothing and has had no use for the whole retention window
-- loses their name, email and directory details. Their teammate row stays, with the same id and
-- the same directory object id, so every total, bill and unit figure keeps pointing at it.
--
--   personal_removed_at  when the fields were removed; NULL = never removed
--   email_key            a keyed hash of the lower-cased email, so the same person is matched to the
--                        same row when they return. The key lives outside the database, so the hash
--                        cannot be reversed or tested by someone holding only a copy of the data.
--
--   teammate_provisional_email_idx  serves the check that keeps anyone whose unconfirmed install shares
--                        their email: removing the email would stop the usage view hiding that install.
--
-- Nothing here changes a row. The removal itself is off until PERSONAL_FIELD_REMOVAL_ENABLED=true.

ALTER TABLE teammate ADD COLUMN personal_removed_at timestamptz;
ALTER TABLE teammate ADD COLUMN email_key text;

CREATE UNIQUE INDEX teammate_email_key_unique ON teammate (email_key) WHERE email_key IS NOT NULL;

CREATE INDEX teammate_provisional_email_idx ON teammate (lower(email)) WHERE provisional;

COMMENT ON COLUMN teammate.personal_removed_at IS
  'When this person''s name, email and directory details were removed because they never signed in, held nothing and had no use for the retention window. NULL = never removed. The row, its id and its directory object id are kept, so totals do not move.';
COMMENT ON COLUMN teammate.email_key IS
  'HMAC-SHA256 of lower(trim(email)), keyed by a secret held outside the database (derived from NUXT_HMAC_SESSION_KEY). Set only while personal_removed_at is set. A returning person is matched to this row by hashing the email they arrive with. A changed email, or a rotated or lost key, means no match and a new row.';
