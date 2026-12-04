import { defineEventHandler, createError, readValidatedBody, getHeader, setResponseStatus } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { resolveEnterpriseCredential, MissingGithubAppKeyError } from '../../../../../reconciliation/credentials'
import { GithubCopilotClient } from '../../../../../reconciliation/adapters/github-client'
import { GithubAppAuth } from '../../../../../reconciliation/adapters/github-app-auth'
import { seatLicenseOrg } from '../../../../../reconciliation/adapters/github'
import { clientAddress } from '../../../../../utils/client-address'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const Body = z.object({ enterpriseId: z.string().regex(UUID_RE) })

const MAX_DISCOVER_ORGS = 500

function classifyGithubError(err: unknown): string {
  const detail = (err as { data?: { detail?: string } } | null)?.data?.detail ?? ''
  if (/HTTP 401/.test(detail)) return '401-unauthorized'
  if (/HTTP 403/.test(detail)) return '403-forbidden-scope'
  if (/HTTP 404/.test(detail)) return '404-wrong-endpoint'
  if (/HTTP 429/.test(detail)) return '429-rate-limited'
  return 'connect-failed'
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidatedBody(event, (d) => Body.parse(d))
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const entRows = await tx.execute<{ external_id: string; provider: string; github_app_id: string | null }>(sql`
      SELECT external_id, provider, github_app_id FROM provider_enterprise WHERE id = ${body.enterpriseId}::uuid LIMIT 1
    `)
    const ent = [...entRows][0]
    if (!ent) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Enterprise not found',
        data: { type: 'https://tokenscope.example.com/errors/not-found', title: 'Enterprise not found', status: 404, detail: 'No provider_enterprise matches enterpriseId.' },
      })
    }
    if (ent.provider !== 'github') {
      throw createError({
        statusCode: 400,
        statusMessage: 'Not a GitHub enterprise',
        data: { type: 'https://tokenscope.example.com/errors/validation', title: 'Not a GitHub enterprise', status: 400, detail: 'Org discovery is GitHub-only; Anthropic uses the per-org Discover probe.' },
      })
    }

    const credentialKind = ent.github_app_id?.trim() ? 'github-app' : 'github-pat'
    let credential
    try {
      credential = await resolveEnterpriseCredential(tx, { provider: 'github', externalId: ent.external_id })
    } catch (err) {
      if (!(err instanceof MissingGithubAppKeyError)) throw err
      credential = null
    }
    if (!credential) {
      setResponseStatus(event, 422)
      return { reason: 'no-key', credentialKind }
    }

    let orgs: string[]
    let capped: boolean
    try {
      const set = new Set<string>()
      if (credential.kind === 'github-app') {
        const census = await GithubCopilotClient.withApp(
          ent.external_id,
          new GithubAppAuth(credential.appId!, credential.value),
        ).listInstallableOrganizations()
        capped = census.pagesCapped
        for (const org of census.organizations) set.add(org.login.trim().toLowerCase())
      } else {
        const pull = await GithubCopilotClient.withPat(ent.external_id, credential.value).listSeatsWithDiagnostics()
        capped = pull.pagesCapped
        for (const seat of pull.seats) {
          const org = seatLicenseOrg(seat)
          if (org) set.add(org.trim().toLowerCase())
        }
      }
      const all = [...set].filter((o) => o.length > 0).sort()
      if (all.length > MAX_DISCOVER_ORGS) capped = true
      orgs = all.slice(0, MAX_DISCOVER_ORGS)
    } catch (err) {
      setResponseStatus(event, 422)
      return { reason: classifyGithubError(err), credentialKind }
    }

    const out: Array<{ login: string; status: 'created' | 'linked' | 'already' }> = []
    let created = 0
    let linked = 0
    let alreadyLinked = 0
    for (const login of orgs) {
      const existing = await tx.execute<{ id: string; provider_enterprise_id: string | null }>(sql`
        SELECT id::text AS id, provider_enterprise_id::text AS provider_enterprise_id
        FROM provider_org WHERE provider = 'github' AND lower(external_org_id) = lower(${login}) LIMIT 1
      `)
      const row = [...existing][0]
      if (!row) {
        const ins = await tx.execute<{ id: string }>(sql`
          INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode, billing, provider_enterprise_id)
          VALUES ('github', ${login}, ${login}, 'reconciled', 'tracked', ${body.enterpriseId}::uuid)
          RETURNING id::text AS id
        `)
        created += 1
        out.push({ login, status: 'created' })
        await recordAuditEvent(tx, {
          eventType: 'provider-org-discovered',
          actorTeammateId: caller.teammateId,
          subjectKind: 'provider-org',
          subjectId: [...ins][0]!.id,
          payload: { provider: 'github', external_org_id: login, provider_enterprise_id: body.enterpriseId, via: 'github-discover-orgs' },
          ipAddress: ip,
          userAgent: ua,
        })
      } else if (row.provider_enterprise_id !== body.enterpriseId) {
        await tx.execute(sql`
          UPDATE provider_org SET provider_enterprise_id = ${body.enterpriseId}::uuid WHERE id = ${row.id}::uuid
        `)
        linked += 1
        out.push({ login, status: 'linked' })
        await recordAuditEvent(tx, {
          eventType: 'provider-org-discovered',
          actorTeammateId: caller.teammateId,
          subjectKind: 'provider-org',
          subjectId: row.id,
          payload: { provider: 'github', external_org_id: login, provider_enterprise_id: body.enterpriseId, via: 'github-discover-orgs', linked: true },
          ipAddress: ip,
          userAgent: ua,
        })
      } else {
        alreadyLinked += 1
        out.push({ login, status: 'already' })
      }
    }

    return { discovered: orgs.length, created, linked, alreadyLinked, credentialKind, capped, orgs: out }
  })
})
