// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import { githubRepoFingerprint } from '../../../shared/projects/repo-fingerprint'
import type { Session } from '../../../server/utils/auth'
import projectHandler from '../../../server/api/v1/me/projects/[code]/index.get'

// why(invariant): the By repository block lists finished UTC months only, so the clock sits after June ends to let June show.
const CLOCK = '2026-07-05T09:00:00Z'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let enterpriseId = ''
let memberId = ''
let otherMemberId = ''
let projectId = ''
let otherProjectId = ''

interface Payload {
  budget: { window_cost_usd: string }
  copilot_by_repository: { bound_repositories: number; lines: { month: string; repository: string | null; cost_usd: string }[] }
}

function ev(teammateId: string, code: string, url = '/x?month=2026-06') {
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code }, serverClock: resolveServerClock(new Date(CLOCK)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450', cookie: '' } } },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() { return false },
      },
    },
  }
  const session = { teammateId, email: 'cr@x.test', displayName: 'Cr', role: 'developer', regionId, orgPath: 'cr', issuedAt: new Date().toISOString() } as unknown as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof projectHandler>[0]
}

const get = (teammateId: string, code: string, url?: string) => projectHandler(ev(teammateId, code, url)) as unknown as Promise<Payload>

const spend = (month: string, repoKey: string, net: number, org = 'acme', sku = 'Copilot AI Credits') =>
  t.client`INSERT INTO copilot_repo_spend (month, provider_enterprise_id, organization_name, repository_name, repo_key, repo_fingerprint, sku, net_usd, gross_usd, item_count)
           VALUES (${month}::date, ${enterpriseId}::uuid, ${org}, ${repoKey}, ${repoKey}, ${githubRepoFingerprint(repoKey)}, ${sku}, ${net}, ${net}, 1)`

const bind = (project: string, fullName: string, from = '2026-01-01T00:00:00Z', to: string | null = null) =>
  t.client`INSERT INTO repo_project_map (repo_provider, repo_full_name, repo_fingerprint, project_id, effective_from, effective_to)
           VALUES ('github', ${fullName}, ${githubRepoFingerprint(fullName)}, ${project}::uuid, ${from}::timestamptz, ${to}::timestamptz)`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'cr', displayName: 'Cr' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'cr', code: 'cr', displayName: 'Cr', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = bu!.id
  const mk = async (oid: string, email: string) => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: oid, email, regionId, orgUnitId }).returning()
    return tm!.id
  }
  memberId = await mk('oid-cr-a', 'cr.a@x.test')
  otherMemberId = await mk('oid-cr-b', 'cr.b@x.test')
  const mkProject = async (code: string, hash: string) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({ code, codeHash: hash, displayName: code, type: 'billable', regionId, costOwningUnitId: orgUnitId })
      .returning()
    return p!.id
  }
  projectId = await mkProject('CR-1', 'h-cr-1')
  otherProjectId = await mkProject('CR-2', 'h-cr-2')
  for (const [pid, tm] of [[projectId, memberId], [otherProjectId, otherMemberId]] as const) {
    await t.db.insert(schema.projectAssignment).values({
      projectId: pid,
      teammateId: tm,
      effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    })
  }
  const [ent] = await t.db
    .insert(schema.providerEnterprise)
    .values({ provider: 'github', externalId: 'cr-ent', displayName: 'cr-ent', reconciliationMode: 'reconciled' })
    .returning()
  enterpriseId = ent!.id
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM copilot_repo_spend`
  await t.client`DELETE FROM repo_project_map`
})

describe('/me/projects/{code}: By repository (Copilot)', () => {
  it('a Business Unit owner who is not on the project gets one amount per month and no repository name', async () => {
    const [owner] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-cr-own', email: 'cr.own@x.test', regionId, orgUnitId }).returning()
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${orgUnitId}::uuid, ${owner!.id}::uuid)`
    await bind(projectId, 'acme/web')
    await bind(projectId, 'acme/api')
    await spend('2026-06-01', 'acme/web', 7)
    await spend('2026-06-01', 'acme/api', 2)
    const p = await get(owner!.id, 'CR-1')
    expect(p.copilot_by_repository.lines).toEqual([{ month: '2026-06-01', repository: null, cost_usd: '9.00' }])
    expect(JSON.stringify(p)).not.toContain('acme/')
  })

  it('a bound repository shows its spend per month, and an unbound one does not', async () => {
    await bind(projectId, 'Acme/Web')
    await spend('2026-06-01', 'acme/web', 7)
    await spend('2026-06-01', 'acme/web', 1.5, 'acme', 'Copilot Cloud Agent')
    await spend('2026-06-01', 'acme/unbound', 99)
    const p = await get(memberId, 'CR-1')
    expect(p.copilot_by_repository.bound_repositories).toBe(1)
    expect(p.copilot_by_repository.lines).toEqual([{ month: '2026-06-01', repository: 'Acme/Web', cost_usd: '8.50' }])
  })

  it('only the months in the window are listed', async () => {
    await bind(projectId, 'acme/web')
    await spend('2026-05-01', 'acme/web', 4)
    await spend('2026-06-01', 'acme/web', 6)
    const june = await get(memberId, 'CR-1')
    expect(june.copilot_by_repository.lines.map((l) => l.month)).toEqual(['2026-06-01'])
    const both = await get(memberId, 'CR-1', '/x?from=2026-05-01&to=2026-06-30')
    expect(both.copilot_by_repository.lines.map((l) => [l.month, l.cost_usd])).toEqual([['2026-06-01', '6.00'], ['2026-05-01', '4.00']])
  })

  it('a repository moved from one project to another shows each month only on the project bound for that whole month', async () => {
    await bind(projectId, 'acme/web', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z')
    await bind(otherProjectId, 'acme/web', '2026-06-01T00:00:00Z')
    await spend('2026-05-01', 'acme/web', 4)
    await spend('2026-06-01', 'acme/web', 6)
    const first = await get(memberId, 'CR-1', '/x?from=2026-05-01&to=2026-06-30')
    expect(first.copilot_by_repository.lines.map((l) => [l.month, l.cost_usd])).toEqual([['2026-05-01', '4.00']])
    const second = await get(otherMemberId, 'CR-2', '/x?from=2026-05-01&to=2026-06-30')
    expect(second.copilot_by_repository.lines.map((l) => [l.month, l.cost_usd])).toEqual([['2026-06-01', '6.00']])
  })

  it('never changes the project total or the budget figure', async () => {
    await bind(projectId, 'acme/web')
    const before = await get(memberId, 'CR-1')
    await spend('2026-06-01', 'acme/web', 500)
    const after = await get(memberId, 'CR-1')
    expect(after.copilot_by_repository.lines).toHaveLength(1)
    expect(after.budget.window_cost_usd).toBe(before.budget.window_cost_usd)
  })

  it('a project with bound repositories and no named spend says so with an empty list; one with none binds nothing', async () => {
    await bind(projectId, 'acme/web')
    const bound = await get(memberId, 'CR-1')
    expect(bound.copilot_by_repository).toEqual({ bound_repositories: 1, lines: [] })
    const none = await get(otherMemberId, 'CR-2')
    expect(none.copilot_by_repository).toEqual({ bound_repositories: 0, lines: [] })
  })

  it("another project's repository spend never reaches this project, and a non-member still gets 404", async () => {
    await bind(otherProjectId, 'acme/secret')
    await spend('2026-06-01', 'acme/secret', 40)
    const mine = await get(memberId, 'CR-1')
    expect(mine.copilot_by_repository).toEqual({ bound_repositories: 0, lines: [] })
    await expect(get(memberId, 'CR-2')).rejects.toMatchObject({ statusCode: 404 })
    const theirs = await get(otherMemberId, 'CR-2')
    expect(theirs.copilot_by_repository.lines).toEqual([{ month: '2026-06-01', repository: 'acme/secret', cost_usd: '40.00' }])
  })
})
