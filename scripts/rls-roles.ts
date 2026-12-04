// why(invariant): constants only, zero imports; the runtime image has no server/, so boot-time code reads these raw from scripts/

export const RLS_APP_ROLE = 'tokenscope_app'

export const AZURE_PG_ADMIN_ROLE = 'azure_pg_admin'

export const RLS_BOOTSTRAP_TABLE_NAMES: readonly string[] = [
  'oauth_token',
  'teammate',
  'org_unit',
  'instance_attestation',
  'audit_event',
] as const

export const RLS_CUTOVER_SWEEP_SEED_NAME = 'rls-cutover-sweep'

// why(rls): the ledger only decides whether the sweep runs; a table that is ENABLEd and FORCEd is never disabled, whatever the ledger says
// why(rls): v2 sweeps the tables migrations 0136..0213 ENABLEd after v1 shipped, which the binding gate refused on every cut-over install (issue 861); tests/unit/db/migration-rls-enable.test.ts keeps a v3 from being needed
export const RLS_CUTOVER_SWEEP_VERSION = 2

// why(invariant): classid 100 stays outside server/db/advisory-lock.ts LOCK_NAMESPACE (1..9); boot code cannot import that file, so the key spaces are kept disjoint by value
export const RLS_PROVISION_LOCK_CLASS = 100
export const RLS_PROVISION_LOCK_KEY = 1
export const RLS_CUTOVER_SWEEP_LOCK_KEY = 2
export const MIGRATE_LOCK_KEY = 3

// why(provider): pg_has_role(..., 'SET') is the only form that matches whether SET ROLE succeeds; MEMBER and USAGE disagree, and it needs PostgreSQL 16+
export const CREATEROLE_VIA_SET_ROLE_SQL = `
  SELECT g.rolname::text AS rolname
    FROM pg_roles g
   WHERE (g.rolsuper OR g.rolcreaterole)
     AND g.rolname <> current_user
     AND pg_has_role(current_user, g.oid, 'SET')
   ORDER BY 1
`
