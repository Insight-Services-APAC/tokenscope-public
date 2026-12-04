// why(rls): these tables have RLS disabled so the pre-identity lookups (bearer, redeem) can run; every entry is a hole in the control, so add one only with the query that forced it.

export { RLS_APP_ROLE } from '../../scripts/rls-roles'

export interface RlsBootstrapTable {
  table: string
  reason: string
}

export const RLS_BOOTSTRAP_TABLES: readonly RlsBootstrapTable[] = [
  {
    table: 'oauth_token',
    reason:
      'requireOAuthBearer looks the presented token up to DISCOVER the teammate — there is no identity to set before this read (server/auth/oauth-bearer.ts).',
  },
  {
    table: 'teammate',
    reason:
      'Joined by both bootstrap paths to resolve region and role from the token/attestation owner.',
  },
  {
    table: 'org_unit',
    reason:
      "Joined by both bootstrap paths for the caller's org_path (teammate.org_unit_id → org_unit.path). Missed by the first two versions of this list.",
  },
  {
    table: 'instance_attestation',
    reason:
      '/setup/redeem reads the attestation named by a consumed handoff code, before withDeferredMachineRls can adopt an identity (server/api/v1/setup/redeem.post.ts).',
  },
  {
    table: 'audit_event',
    reason:
      'The pre-identity paths AUDIT themselves: /setup/enroll writes audit_event at :144 inside a transaction that never adopts an identity, and oauth/token, /register and /revoke do the same. Its only policy (audit_event_admin_only) admits platform-admin and nothing else, so the INSERT is denied and the whole enrolment rolls back — a 500 for every new device. Found by the THIRD review of this list; the design doc had made the same ENABLE-vs-FORCE mistake in its §4 as it had in §5.',
  },
] as const

export { RLS_BOOTSTRAP_TABLE_NAMES } from '../../scripts/rls-roles'
