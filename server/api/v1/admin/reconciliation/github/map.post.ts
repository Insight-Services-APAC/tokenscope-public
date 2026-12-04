import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { readValidated } from '../../../../../utils/validated-body'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { getDirectoryUserByOid, type DirectoryUser } from '../../../../../azure/directory'
import { assertDirectoryIdentityPickable, provisionDirectoryTeammate } from '../../../../../auth/provision-directory-teammate'
import { loadDirectoryExclusionPatterns } from '../../../../../utils/directory-exclusions'
import { regionForLicenseOrg } from '../../../../../reconciliation/org-region'
import { translatePgConstraintError } from '../../../../../utils/pg-constraint-error'
import { clientAddress } from '../../../../../utils/client-address'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const Body = z
  .object({
    enterpriseId: z.string().regex(UUID_RE),
    teammateId: z.string().regex(UUID_RE).optional(),
    directoryOid: z.string().trim().min(1).max(200).optional(),
    login: z.string().min(1).max(200).regex(/^[\w.@+-]+$/, 'invalid login characters'),
    licenseOrg: z.string().min(1).max(200).regex(/^[\w.-]+$/).nullish(),
  })
  .refine((b) => (b.teammateId ? 1 : 0) + (b.directoryOid ? 1 : 0) === 1, {
    message: 'provide exactly one of teammateId or directoryOid',
  })

function badRequest(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'Invalid identity map',
    data: { type: 'https://tokenscope.example.com/errors/validation', title: 'Invalid identity map', status: 400, detail },
  })
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const login = body.login.trim().toLowerCase()
  const licenseOrg = body.licenseOrg ? body.licenseOrg.trim().toLowerCase() : null

  let dirUser: DirectoryUser | null = null
  if (body.directoryOid) {
    dirUser = await getDirectoryUserByOid(body.directoryOid)
    if (!dirUser) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Directory user not found',
        data: {
          type: 'https://tokenscope.example.com/errors/directory-user',
          title: 'Directory user not found',
          status: 404,
          detail: 'No Entra directory user matches that object id. Pick a person from the search results.',
        },
      })
    }
  }

  return await withRequestRls(event, async (tx) => {
    if (dirUser) {
      assertDirectoryIdentityPickable(dirUser, await loadDirectoryExclusionPatterns(tx))
    }

    const entRows = await tx.execute<{ provider: string; external_id: string }>(sql`
      SELECT provider, external_id FROM provider_enterprise WHERE id = ${body.enterpriseId}::uuid LIMIT 1
    `)
    const ent = [...entRows][0]
    if (!ent) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Enterprise not found',
        data: { type: 'https://tokenscope.example.com/errors/not-found', title: 'Enterprise not found', status: 404, detail: 'No provider_enterprise matches enterpriseId.' },
      })
    }
    if (ent.provider !== 'github') badRequest('The identity map is GitHub-only.')
    const slug = ent.external_id.toLowerCase()

    let teammateId: string
    let provisioned = false
    let adopted = false
    if (dirUser) {
      const candidateRegionId = (licenseOrg ? await regionForLicenseOrg(tx, licenseOrg) : null) ?? caller.regionId
      await requireRegionScope(event, candidateRegionId)
      const outcome = await provisionDirectoryTeammate(tx, dirUser, caller.teammateId, {
        regionId: candidateRegionId,
        fallbackOrgUnitId: '',
        via: 'copilot-login-map',
      })
      teammateId = outcome.teammateId
      provisioned = outcome.provisioned
      adopted = outcome.adopted
    } else {
      teammateId = body.teammateId!
    }

    const tmRows = await tx.execute<{ provisional: boolean; region_id: string; is_active: boolean }>(sql`
      SELECT provisional, is_active, region_id::text AS region_id FROM teammate WHERE id = ${teammateId}::uuid LIMIT 1
    `)
    const tm = [...tmRows][0]
    if (!tm) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Teammate not found',
        data: { type: 'https://tokenscope.example.com/errors/not-found', title: 'Teammate not found', status: 404, detail: 'No teammate matches teammateId.' },
      })
    }
    await requireRegionScope(event, tm.region_id)
    if (tm.provisional) badRequest('Cannot map to a provisional (shadow) teammate — pick a real teammate.')
    if (!tm.is_active) badRequest('Cannot map to a deactivated teammate — pick an active teammate.')

    const boundRows = await tx.execute<{ region_id: string }>(sql`
      SELECT DISTINCT t.region_id::text AS region_id
      FROM teammate_identity_map tim
      JOIN teammate t ON t.id = tim.teammate_id
      WHERE tim.system = 'github'
        AND (COALESCE(tim.enterprise_slug, '') = ${slug} OR tim.enterprise_slug IS NULL)
        AND lower(tim.identifier) = ${login}
    `)
    for (const bound of boundRows) await requireRegionScope(event, bound.region_id)

    let mapId: string
    try {
      mapId = await (async () => {
        const [row] = await tx.execute<{ id: string }>(sql`
          INSERT INTO teammate_identity_map (
            teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug,
            license_org, billing_relationship, source, is_pinned, is_canonical, verified_at
          ) VALUES (
            ${teammateId}::uuid, 'github', ${login}, 'username', ${login}, ${slug},
            ${licenseOrg}, 'enterprise-reconciled', 'admin-manual', false, false, now()
          )
          ON CONFLICT (system, (COALESCE(enterprise_slug, '')), (lower(identifier)))
          DO UPDATE SET
            teammate_id = EXCLUDED.teammate_id,
            github_login = EXCLUDED.github_login,
            license_org = EXCLUDED.license_org,
            billing_relationship = EXCLUDED.billing_relationship,
            source = EXCLUDED.source,
            verified_at = EXCLUDED.verified_at
          RETURNING id::text AS id
        `)
        return row!.id
      })()
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23503': { status: 404, title: 'Teammate not found', detail: 'The teammate was deleted while mapping.' },
        '23505': { title: 'Login mapped concurrently', detail: 'That login was mapped concurrently — reload and retry.' },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'copilot-login-mapped',
      actorTeammateId: caller.teammateId,
      subjectKind: 'teammate',
      subjectId: teammateId,
      payload: {
        system: 'github',
        enterprise_slug: slug,
        login,
        license_org: licenseOrg,
        source: 'admin-manual',
        provisioned,
        adopted,
        directory_oid: body.directoryOid ?? null,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id: mapId, enterpriseSlug: slug, login, teammateId, provisioned, adopted, source: 'admin-manual' }
  })
})
