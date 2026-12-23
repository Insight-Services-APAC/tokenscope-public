// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { syncGithubIdentities } from '../../../server/reconciliation/adapters/github-identity'
import type {
  GithubDirectoryClient,
  SeatHolderProvisioner,
} from '../../../server/reconciliation/adapters/github-identity'
import type { GithubSeat, SamlIdentity } from '../../../server/reconciliation/adapters/github-client'

let t: TestDb
let teammateId = ''
const ENT = 'acme-partner-demo'

process.env.NUXT_GITHUB_PAT_PARTNER_DEMO = 'stub-pat-not-used'

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (gen_random_uuid(), 'apac-id', 'APAC')`
  const [region] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'apac-id'`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
    VALUES (gen_random_uuid(), ${region!.id}, 'apac.id', 'id-bu', 'ID BU', 'bu')`
  const [org] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = 'id-bu'`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
    VALUES (gen_random_uuid(), 'oid-id', 'veli@example.com', ${region!.id}, ${org!.id})`
  const [tm] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE entra_oid = 'oid-id'`
  teammateId = tm!.id

  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, credential_secret_name)
    VALUES ('github', ${ENT}, 'Acme Partner Demo', 'reconciled', 'partner-demo')`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM teammate_identity_map WHERE system = 'github'`
})

function stubClient(seats: GithubSeat[], saml: Record<string, SamlIdentity[]>): GithubDirectoryClient {
  return {
    listSeats: async () => seats,
    listSamlIdentities: async (org: string) => saml[org] ?? [],
  }
}

function seat(login: string, org: string): GithubSeat {
  return { assignee: { login }, organization: { login: org } } as GithubSeat
}

const deps = (client: GithubDirectoryClient, provisionSeatHolder?: SeatHolderProvisioner) => ({
  clientFor: () => client,
  now: () => new Date('2026-06-08T00:00:00.000Z'),
  provisionSeatHolder: provisionSeatHolder ?? (async () => null),
})

async function mapRows() {
  return t.client<{ identifier: string; teammate_id: string; enterprise_slug: string; sso_email: string; source: string }[]>`
    SELECT identifier, teammate_id::text AS teammate_id, enterprise_slug, sso_email, source
    FROM teammate_identity_map WHERE system = 'github' ORDER BY identifier`
}

describe('syncGithubIdentities (DB path)', () => {
  it('upserts a resolvable login and carries forward the unresolvable ones (provisioning off)', async () => {
    const client = stubClient(
      [seat('octocat', 'acme'), seat('no-email', 'acme'), seat('no-teammate', 'acme')],
      {
        acme: [
          { login: 'octocat', ssoEmail: 'veli@example.com' },
          { login: 'no-teammate', ssoEmail: 'stranger@elsewhere.com' },
        ],
      },
    )
    const res = await syncGithubIdentities(t.db, deps(client))
    expect(res).toEqual({ provider: 'github', upserts: 1, failed: [], noCredential: 0 })

    const rows = await mapRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      identifier: 'octocat',
      teammate_id: teammateId,
      enterprise_slug: ENT,
      sso_email: 'veli@example.com',
      source: 'directory-sync',
    })
    expect(rows[0]!.enterprise_slug).toBe(rows[0]!.enterprise_slug.toLowerCase())
  })

  it('PROVISIONS a seat-holder with a SAML email but no teammate, then maps them (ADR-0010 rule 1)', async () => {
    const calls: Array<{ email: string; fallbackRegionId: string | null }> = []
    const provisioner: SeatHolderProvisioner = async ({ email, fallbackRegionId }) => {
      calls.push({ email, fallbackRegionId })
      if (email !== 'stranger@elsewhere.com') return null
      await t.client`
        INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
        SELECT gen_random_uuid(), 'bill:stranger', ${email}, ou.region_id, ou.id
        FROM org_unit ou WHERE ou.code = 'id-bu'`
      const [p] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE entra_oid = 'bill:stranger'`
      return p!.id
    }
    const client = stubClient([seat('no-teammate', 'acme')], {
      acme: [{ login: 'no-teammate', ssoEmail: 'stranger@elsewhere.com' }],
    })

    const res = await syncGithubIdentities(t.db, deps(client, provisioner))
    expect(res.upserts).toBe(1)
    expect(calls).toEqual([{ email: 'stranger@elsewhere.com', fallbackRegionId: null }])

    const [prov] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE entra_oid = 'bill:stranger'`
    const rows = await mapRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ identifier: 'no-teammate', teammate_id: prov!.id, source: 'directory-sync' })
  })

  it('an enterprise that cannot be read is named in the result', async () => {
    const down = { listSeats: async () => { throw Object.assign(new Error('for nobody@example.com'), { code: 'ECONNRESET' }) }, listSamlIdentities: async () => [] } as unknown as GithubDirectoryClient
    const res = await syncGithubIdentities(t.db, deps(down))
    expect(res).toMatchObject({ upserts: 0, noCredential: 0 })
    expect(res.failed, 'the class of the failure, never its text').toEqual([`${ENT}: code ECONNRESET`])
  })

  it('leaves an admin-manual mapping alone on sync', async () => {
    const [other] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, region_id, org_unit_id)
      SELECT 'oid-manual-other', 'other@example.com', region_id, org_unit_id FROM teammate WHERE id = ${teammateId}::uuid
      RETURNING id::text AS id`
    await t.client`
      INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug,
        sso_email, billing_relationship, source, is_pinned, is_canonical)
      VALUES (${other!.id}::uuid, 'github', 'octocat', 'username', 'octocat', ${ENT},
        'other@example.com', 'enterprise-reconciled', 'admin-manual', false, false)`
    const client = stubClient([seat('octocat', 'acme')], { acme: [{ login: 'octocat', ssoEmail: 'veli@example.com' } as SamlIdentity] })
    await syncGithubIdentities(t.db, deps(client))
    const rows = await mapRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ teammate_id: other!.id, source: 'admin-manual', sso_email: 'other@example.com' })
  })

  it('is idempotent and refreshes on a second run (UPSERT, not duplicate)', async () => {
    const client = stubClient([seat('octocat', 'acme')], {
      acme: [{ login: 'octocat', ssoEmail: 'veli@example.com' }],
    })
    await syncGithubIdentities(t.db, deps(client))
    await syncGithubIdentities(t.db, deps(client))
    const rows = await mapRows()
    expect(rows).toHaveLength(1)
  })

  it('records a per-enterprise summary audit event', async () => {
    const client = stubClient([seat('octocat', 'acme')], {
      acme: [{ login: 'octocat', ssoEmail: 'veli@example.com' }],
    })
    const before = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM audit_event WHERE event_type = 'identity-sync-github'`
    await syncGithubIdentities(t.db, deps(client))
    const audits = await t.client<{ subject_kind: string; payload: { after: { upserts: number }; context: { enterpriseSlug: string } } }[]>`
      SELECT subject_kind, payload FROM audit_event
      WHERE event_type = 'identity-sync-github' ORDER BY ts_recorded DESC LIMIT 1`
    const after = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM audit_event WHERE event_type = 'identity-sync-github'`
    expect(Number(after[0]!.c) - Number(before[0]!.c)).toBe(1)
    expect(audits[0]!.subject_kind).toBe('provider_enterprise')
    expect(audits[0]!.payload.context.enterpriseSlug).toBe(ENT)
    expect(audits[0]!.payload.after.upserts).toBe(1)
  })

  it('degrades an org whose SAML bridge is unavailable, keeping the others', async () => {
    const client: GithubDirectoryClient = {
      listSeats: async () => [seat('octocat', 'good-org'), seat('other', 'bad-org')],
      listSamlIdentities: async (org: string) => {
        if (org === 'bad-org') throw new Error('SAML unavailable (not SSO-authorised)')
        return [{ login: 'octocat', ssoEmail: 'veli@example.com' }]
      },
    }
    const res = await syncGithubIdentities(t.db, deps(client))
    expect(res.upserts).toBe(1)
    const rows = await mapRows()
    expect(rows.map((r) => r.identifier)).toEqual(['octocat'])
  })

  it('cannot clobber a self-service link in the enterprise_slug=NULL lane (M-3)', async () => {
    await t.client`
      INSERT INTO teammate_identity_map
        (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug, sso_email, source)
      VALUES
        (${teammateId}, 'github', 'octocat', 'username', 'octocat', NULL, 'self@example.com', 'self-service')`

    const client = stubClient([seat('octocat', 'acme')], {
      acme: [{ login: 'octocat', ssoEmail: 'veli@example.com' }],
    })
    await syncGithubIdentities(t.db, deps(client))

    const rows = await mapRows()
    expect(rows).toHaveLength(2)
    const selfRow = rows.find((r) => r.enterprise_slug === null)
    const dirRow = rows.find((r) => r.enterprise_slug === ENT)
    expect(selfRow!.source).toBe('self-service')
    expect(selfRow!.sso_email).toBe('self@example.com')
    expect(dirRow!.source).toBe('directory-sync')
  })
})
