-- 0209: copilot_seat_roster, the latest GitHub Copilot seat roster per enterprise (issue 683, spec item 16).
--
-- GitHub returns last_activity_at and created_at on every seat; the roster pull used to drop both.
-- One row per (enterprise, login), replaced wholesale by each complete roster pull in the same
-- transaction, so the table always equals the last successful roster. The unused-seats reader
-- (server/governance/unused-seats.ts) applies the 30-day rule at read time.
CREATE TABLE copilot_seat_roster (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_enterprise_id uuid NOT NULL REFERENCES provider_enterprise(id) ON DELETE CASCADE,
  github_login text NOT NULL,
  license_org text,
  teammate_id uuid REFERENCES teammate(id),
  last_activity_at timestamptz,
  created_at timestamptz,
  seen_at timestamptz NOT NULL
);

CREATE UNIQUE INDEX copilot_seat_roster_login_unique
  ON copilot_seat_roster (provider_enterprise_id, lower(github_login));
CREATE INDEX copilot_seat_roster_teammate_idx ON copilot_seat_roster (teammate_id)
  WHERE teammate_id IS NOT NULL;

ALTER TABLE copilot_seat_roster ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON copilot_seat_roster FROM PUBLIC;
CREATE POLICY copilot_seat_roster_admin_only ON copilot_seat_roster
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE copilot_seat_roster IS
  'Latest Copilot seat roster per provider_enterprise with last_activity_at and created_at from GitHub. Replaced per enterprise by each complete roster pull (server/reconciliation/copilot-seat-roster.ts); an incomplete pull leaves it untouched. Read by unusedSeats (server/governance/unused-seats.ts). teammate_id is the identity-map result at pull time, null when unmapped.';
