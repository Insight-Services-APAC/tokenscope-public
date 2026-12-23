import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../../drizzle/schema'
import { recordAuditEvent } from '../../db/audit'
import { describeError } from '../../utils/redact-probe-error'
import { failureClass } from '../../workers/copilot-pool-bill'
import { restoreRemovedByEmail } from '../../identity/removed-person'
import { resolveEnterpriseCredential, type ResolvedCredential } from '../credentials'
import { provisionAndPlace } from '../placement-service'
import { makePlacementStore } from '../placement-store'
import { regionForLicenseOrg } from '../org-region'
import type { IdentityResolver } from './registry'
import { GithubCopilotClient } from './github-client'
import { GithubAppAuth } from './github-app-auth'

type Db = PostgresJsDatabase<typeof schema>

export type SeatHolderProvisioner = (args: {
  email: string
  fallbackRegionId: string | null
}) => Promise<string | null>

export type GithubDirectoryClient = Pick<
  GithubCopilotClient,
  'listSeats' | 'listSamlIdentities' | 'listOrgCopilotSeats'
>

export interface GithubIdentityDeps {
  clientFor?: (enterpriseSlug: string, credential: ResolvedCredential) => GithubDirectoryClient
  now?: () => Date
  graphCanonicalEmail?: (ssoEmail: string) => Promise<string | null>
  provisionSeatHolder?: SeatHolderProvisioner
}

interface SyncCounts {
  upserts: number
  carriedNoEmail: number
  carriedNoTeammate: number
  provisioned: number
  orgsBridged: number
  orgsUnavailable: number
}

export async function resolveTeammateId(
  db: Db,
  ssoEmail: string,
  graphCanonicalEmail: GithubIdentityDeps['graphCanonicalEmail'],
): Promise<string | null> {
  const direct = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM teammate
     WHERE lower(email) = lower(${ssoEmail}) AND NOT provisional
     ORDER BY id LIMIT 1
  `)
  if (direct[0]) return direct[0].id
  const returned = await restoreRemovedByEmail(db, { email: ssoEmail })
  if (returned) return returned

  if (graphCanonicalEmail) {
    const canonical = await graphCanonicalEmail(ssoEmail)
    if (canonical && canonical.toLowerCase() !== ssoEmail.toLowerCase()) {
      const viaGraph = await db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM teammate
         WHERE lower(email) = lower(${canonical}) AND NOT provisional
         ORDER BY id LIMIT 1
      `)
      if (viaGraph[0]) return viaGraph[0].id
      const returnedViaGraph = await restoreRemovedByEmail(db, { email: canonical })
      if (returnedViaGraph) return returnedViaGraph
    }
  }
  return null
}

async function licenseOrgsFor(db: Db, slug: string): Promise<string[]> {
  const rows = await db.execute<{ org: string }>(sql`
    SELECT po.external_org_id AS org
    FROM provider_org po
    JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
    WHERE po.provider = 'github' AND lower(pe.external_id) = lower(${slug})
    ORDER BY po.external_org_id
  `)
  return rows.map((r) => r.org)
}

async function syncOneEnterprise(
  db: Db,
  enterpriseSlug: string,
  client: GithubDirectoryClient,
  credential: ResolvedCredential,
  nowIso: string,
  graphCanonicalEmail: GithubIdentityDeps['graphCanonicalEmail'],
  provisionSeatHolder: SeatHolderProvisioner,
): Promise<SyncCounts> {
  const counts: SyncCounts = { upserts: 0, carriedNoEmail: 0, carriedNoTeammate: 0, provisioned: 0, orgsBridged: 0, orgsUnavailable: 0 }

  const slug = enterpriseSlug.toLowerCase()

  const bindRows: { login: string; licenseOrg: string | null }[] = []
  const emailByLogin = new Map<string, string>()

  if (credential.kind === 'github-app') {
    const orgs = await licenseOrgsFor(db, slug)
    if (orgs.length === 0) {
      console.warn(`[github-identity] ${slug} App mode: no license orgs onboarded (provider_org) — nothing to bridge`)
    }
    for (const org of orgs) {
      try {
        const seats = await client.listOrgCopilotSeats(org)
        for (const s of seats) bindRows.push({ login: s.login, licenseOrg: org })
        const identities = await client.listSamlIdentities(org)
        for (const id of identities) emailByLogin.set(id.login.toLowerCase(), id.ssoEmail)
        counts.orgsBridged += 1
      } catch (err) {
        counts.orgsUnavailable += 1
        console.warn(`[github-identity] ${slug} App mode: license org bridge unavailable for an org: ${String(err)}`)
      }
    }
  } else {
    const seats = await client.listSeats()
    const seatRows = seats
      .map((s) => ({
        login: s.assignee.login,
        licenseOrg: s.organization?.login ?? null,
      }))
      .filter((s) => s.login)
    bindRows.push(...seatRows)

    const distinctOrgs = [...new Set(seatRows.map((s) => s.licenseOrg).filter((o): o is string => !!o))]
    for (const org of distinctOrgs) {
      try {
        const identities = await client.listSamlIdentities(org)
        for (const id of identities) emailByLogin.set(id.login.toLowerCase(), id.ssoEmail)
        counts.orgsBridged += 1
      } catch (err) {
        counts.orgsUnavailable += 1
        console.warn(`[github-identity] ${enterpriseSlug} SAML bridge unavailable for an org: ${String(err)}`)
      }
    }
  }

  for (const seat of bindRows) {
    const ssoEmail = emailByLogin.get(seat.login.toLowerCase())
    if (!ssoEmail) {
      counts.carriedNoEmail += 1
      continue
    }
    let teammateId = await resolveTeammateId(db, ssoEmail, graphCanonicalEmail)
    if (!teammateId) {
      try {
        const fallbackRegionId = await regionForLicenseOrg(db, seat.licenseOrg)
        const provisionedId = await provisionSeatHolder({ email: ssoEmail, fallbackRegionId })
        if (provisionedId) {
          teammateId = provisionedId
          counts.provisioned += 1
        }
      } catch (err) {
        console.warn(`[github-identity] ${enterpriseSlug} seat provisioning failed: ${String(err)}`)
      }
    }
    if (!teammateId) {
      counts.carriedNoTeammate += 1
      continue
    }

    // why(security): a mapping an admin made by hand is never re-pointed by directory sync.
    await db.execute(sql`
      INSERT INTO teammate_identity_map (
        teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug,
        license_org, sso_email, billing_relationship, source, is_pinned, is_canonical,
        verified_at, last_sync_at
      ) VALUES (
        ${teammateId}::uuid, 'github', ${seat.login}, 'username', ${seat.login}, ${slug},
        ${seat.licenseOrg}, ${ssoEmail}, 'enterprise-reconciled', 'directory-sync', false, false,
        ${nowIso}::timestamptz, ${nowIso}::timestamptz
      )
      ON CONFLICT (system, (COALESCE(enterprise_slug, '')), (lower(identifier)))
      DO UPDATE SET
        teammate_id = EXCLUDED.teammate_id,
        github_login = EXCLUDED.github_login,
        license_org = EXCLUDED.license_org,
        sso_email = EXCLUDED.sso_email,
        billing_relationship = EXCLUDED.billing_relationship,
        source = EXCLUDED.source,
        verified_at = EXCLUDED.verified_at,
        last_sync_at = EXCLUDED.last_sync_at
      WHERE teammate_identity_map.source IS DISTINCT FROM 'admin-manual'
    `)
    counts.upserts += 1
  }

  return counts
}

export async function syncGithubIdentities(
  db: Db,
  deps: GithubIdentityDeps = {},
): ReturnType<IdentityResolver> {
  const clientFor =
    deps.clientFor ??
    ((slug: string, credential: ResolvedCredential): GithubDirectoryClient =>
      credential.kind === 'github-app'
        ? GithubCopilotClient.withApp(slug, new GithubAppAuth(credential.appId!, credential.value))
        : GithubCopilotClient.withPat(slug, credential.value))
  const nowIso = (deps.now?.() ?? new Date()).toISOString()
  const provisionSeatHolder: SeatHolderProvisioner =
    deps.provisionSeatHolder ??
    (async ({ email, fallbackRegionId }) => {
      const outcome = await provisionAndPlace(email, {
        store: makePlacementStore(db),
        fallbackRegionId: fallbackRegionId ?? undefined,
      })
      return outcome.teammateId
    })

  const ents = await db.execute<{ id: string; external_id: string }>(sql`
    SELECT id::text AS id, external_id FROM provider_enterprise
    WHERE provider = 'github' AND reconciliation_mode = 'reconciled'
    ORDER BY external_id
  `)

  let totalUpserts = 0
  let noCredential = 0
  const failed: string[] = []
  for (const ent of ents) {
    let counts: SyncCounts
    try {
      const credential = await resolveEnterpriseCredential(db, { provider: 'github', externalId: ent.external_id })
      if (!credential) {
        console.warn(`[github-identity] no credential for enterprise ${ent.external_id} — skipped`)
        noCredential += 1
        continue
      }
      const client = clientFor(ent.external_id, credential)
      counts = await syncOneEnterprise(
        db,
        ent.external_id,
        client,
        credential,
        nowIso,
        deps.graphCanonicalEmail,
        provisionSeatHolder,
      )
    } catch (err) {
      console.warn(`[github-identity] enterprise ${ent.external_id} sync failed: ${describeError(err)}`)
      failed.push(`${ent.external_id}: ${failureClass(err)}`)
      continue
    }
    totalUpserts += counts.upserts

    try {
      await recordAuditEvent(db, {
        eventType: 'identity-sync-github',
        actorSystem: 'worker:identity-sync',
        subjectKind: 'provider_enterprise',
        subjectId: ent.id,
        payload: { after: { ...counts }, context: { enterpriseSlug: ent.external_id } },
      })
    } catch (err) {
      console.warn(`[github-identity] audit write failed for enterprise ${ent.external_id}: ${describeError(err)}`)
    }
  }

  return { provider: 'github', upserts: totalUpserts, failed, noCredential }
}

export function createGithubIdentityResolver(deps: GithubIdentityDeps = {}): IdentityResolver {
  return (db: Db) => syncGithubIdentities(db, deps)
}
