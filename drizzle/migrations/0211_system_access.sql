-- 0211: system_client, system_client_rate and system_client_lookup (issue 711, spec C4).
--
-- A system identity is the credential a timesheet or project system presents to pull AI cost per
-- project per day (GET /api/v1/feed/project-costs). An admin creates it, the token is shown once
-- and only its HMAC hash is stored, it is scoped to named regions or named projects, and revoking
-- it stops access on the next call.
--
-- Both tables are admin-only under RLS like every other admin table. The pre-identity lookup of a
-- presented token cannot read them as an admin, so it goes through system_client_lookup(): SECURITY
-- DEFINER, empty search_path, takes one hash, returns that one client and the creator's RLS
-- identity (the context the feed's reads run under), and nothing else.
CREATE TABLE system_client (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  token_hash text NOT NULL,
  token_hint text NOT NULL,
  scope_kind text NOT NULL,
  region_ids uuid[] NOT NULL DEFAULT '{}',
  project_ids uuid[] NOT NULL DEFAULT '{}',
  rate_limit_per_minute integer NOT NULL DEFAULT 60,
  created_by uuid NOT NULL REFERENCES teammate(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES teammate(id),
  last_used_at timestamptz,
  CONSTRAINT system_client_name_bounded CHECK (char_length(name) BETWEEN 1 AND 80),
  CONSTRAINT system_client_description_bounded CHECK (description IS NULL OR char_length(description) <= 300),
  CONSTRAINT system_client_scope_kind CHECK (scope_kind IN ('regions', 'projects')),
  CONSTRAINT system_client_scope_named CHECK (
    (scope_kind = 'regions' AND cardinality(region_ids) BETWEEN 1 AND 50 AND cardinality(project_ids) = 0)
    OR (scope_kind = 'projects' AND cardinality(project_ids) BETWEEN 1 AND 500 AND cardinality(region_ids) = 0)
  ),
  CONSTRAINT system_client_rate_bounded CHECK (rate_limit_per_minute BETWEEN 1 AND 600)
);

CREATE UNIQUE INDEX system_client_token_hash_unique ON system_client (token_hash);
CREATE INDEX system_client_created_idx ON system_client (created_at DESC);

CREATE TABLE system_client_rate (
  client_id uuid NOT NULL REFERENCES system_client(id) ON DELETE CASCADE,
  minute timestamptz NOT NULL,
  calls integer NOT NULL,
  PRIMARY KEY (client_id, minute)
);

ALTER TABLE system_client ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON system_client FROM PUBLIC;
CREATE POLICY system_client_admin_only ON system_client
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

ALTER TABLE system_client_rate ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON system_client_rate FROM PUBLIC;
CREATE POLICY system_client_rate_admin_only ON system_client_rate
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE system_client IS
  'A system identity for the project cost feed (issue 711). token_hash is the HMAC of the token shown once at creation; token_hint is its last four characters. Scoped to named regions or named projects (system_client_scope_named). Revoked by setting revoked_at; the row is kept for the audit trail.';
COMMENT ON TABLE system_client_rate IS
  'Calls per system client per UTC minute, the feed''s rate limit (server/system-access/rate-limit.ts). Rows older than an hour are removed by the next call that opens a new minute.';

CREATE OR REPLACE FUNCTION system_client_lookup(p_hash text)
RETURNS TABLE (
  id uuid,
  name text,
  scope_kind text,
  region_ids text[],
  project_ids text[],
  rate_limit_per_minute integer,
  revoked_at timestamptz,
  creator_id uuid,
  creator_region_id uuid,
  creator_org_path text,
  creator_role text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.id, c.name, c.scope_kind, c.region_ids::text[], c.project_ids::text[], c.rate_limit_per_minute, c.revoked_at,
         t.id, t.region_id, o.path::text, t.role
    FROM public.system_client c
    JOIN public.teammate t ON t.id = c.created_by
    JOIN public.org_unit o ON o.id = t.org_unit_id
   WHERE c.token_hash = p_hash
$$;

COMMENT ON FUNCTION system_client_lookup(text) IS
  'The pre-identity lookup of a presented system token (server/system-access/credential.ts). SECURITY DEFINER because no identity exists yet to read the admin-only table; returns the one matching client and its creator''s RLS identity, nothing else.';

REVOKE ALL ON FUNCTION system_client_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_client_lookup(text) TO PUBLIC;

-- Support and operations: a standard kind of work beside the six seeded in 0020.
INSERT INTO activity_type (region_id, label, is_standard, sort_order)
VALUES (NULL, 'Support and operations', TRUE, 70)
ON CONFLICT DO NOTHING;
