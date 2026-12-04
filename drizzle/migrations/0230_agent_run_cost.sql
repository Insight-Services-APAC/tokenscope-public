-- Agents' run cost from the cloud cost export, linked to projects by day.
-- Foundry agents are read from the export; Copilot Studio and Microsoft 365
-- agents are entered by hand and carry no per-agent figure.

-- The agent, keyed by (kind, Foundry resource, name). The same name under two
-- Foundry resources is two agents. foundry_resource is the lowercased account
-- segment of the resource id; it is set exactly for Foundry agents.
-- A hand-entered agent belongs to the region of the admin who added it, so two
-- regions can each keep an agent of the same name; region_id is set exactly
-- for those and is NULL for Foundry agents.
CREATE TABLE agent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  foundry_resource text,
  name text NOT NULL,
  first_seen date,
  last_seen date,
  region_id uuid REFERENCES region(id),
  created_by uuid REFERENCES teammate(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_kind_chk CHECK (kind IN ('foundry', 'copilot-studio', 'microsoft-365')),
  CONSTRAINT agent_foundry_resource_chk CHECK ((kind = 'foundry') = (foundry_resource IS NOT NULL)),
  CONSTRAINT agent_region_chk CHECK ((kind = 'foundry') = (region_id IS NULL)),
  CONSTRAINT agent_name_chk CHECK (length(btrim(name)) > 0)
);
CREATE UNIQUE INDEX agent_key_idx ON agent (kind, coalesce(foundry_resource, ''), name) WHERE kind = 'foundry';
CREATE UNIQUE INDEX agent_manual_key_idx ON agent (region_id, kind, lower(name)) WHERE kind <> 'foundry';

-- One row per agent and UTC day: the export's total for that day. cost_usd is
-- NULL when the export gave no US dollar figure and the billing currency is not
-- US dollars; the billing figure is kept either way.
CREATE TABLE agent_cost_day (
  agent_id uuid NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  day date NOT NULL,
  cost_usd numeric(14, 6),
  billing_currency text NOT NULL,
  cost_billing numeric(14, 6) NOT NULL,
  run_id text NOT NULL,
  PRIMARY KEY (agent_id, day)
);
CREATE INDEX agent_cost_day_day_idx ON agent_cost_day (day);

-- Which project an agent's cost belongs to, from a day on. A move ends the
-- current link the day before and opens the next; the exclusion keeps one
-- project per agent per day. An open to_day means "until moved".
CREATE TABLE agent_project_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES project(id),
  from_day date NOT NULL,
  to_day date,
  created_by uuid REFERENCES teammate(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_project_link_period_chk CHECK (to_day IS NULL OR to_day >= from_day),
  CONSTRAINT agent_project_link_no_overlap
    EXCLUDE USING gist (agent_id WITH =, daterange(from_day, to_day, '[]') WITH &&)
);
CREATE INDEX agent_project_link_project_idx ON agent_project_link (project_id);

-- One row: what the export reader has delivered. delivered_through is the last
-- day a run started 24 hours after the day ended covers; first_tagged_day is the
-- first day any tagged agent row appeared.
CREATE TABLE agent_cost_read_status (
  id smallint PRIMARY KEY DEFAULT 1,
  delivered_through date,
  first_tagged_day date,
  last_run_at timestamptz,
  last_outcome text,
  last_detail text,
  retry_after timestamptz,
  CONSTRAINT agent_cost_read_status_singleton_chk CHECK (id = 1)
);

-- Policies only: RLS stays off on a new table until its rollout phase switches it on (the routes check roles and scope regions in SQL).
-- Every signed-in role may read: a project page shows its agents and their
-- cost, and the page's own access decides who sees which project. Writes:
-- platform-admin and the worker lane (global-finops, see 0140); agents and
-- links are also written by region admins, whose routes scope the target
-- project's region in SQL. Cost days and the read status are worker-only.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent', 'agent_cost_day', 'agent_project_link', 'agent_cost_read_status']
  LOOP
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT USING (coalesce(current_setting('app.user_role', true), '') <> '')$p$, t || '_read', t);
    IF t IN ('agent', 'agent_project_link') THEN
      EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL USING (current_setting('app.user_role', true) IN ('admin', 'global-finops', 'platform-admin'))$p$, t || '_admin', t);
    ELSE
      EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'))$p$, t || '_admin', t);
    END IF;
  END LOOP;
END $$;

-- Kinds of work and which part of an agent's life they are: build or support.
-- NULL = the admin has not said, shown as "kind of work not given".
ALTER TABLE activity_type
  ADD COLUMN part text,
  ADD CONSTRAINT activity_type_part_chk CHECK (part IS NULL OR part IN ('build', 'support'));

UPDATE activity_type SET part = 'build'
 WHERE region_id IS NULL AND lower(label) IN ('development', 'testing', 'release', 'documentation', 'research');
UPDATE activity_type SET part = 'support'
 WHERE region_id IS NULL AND lower(label) IN ('support and operations', 'admin');
