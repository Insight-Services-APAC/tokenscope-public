// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { connectDirect } from '../../helpers/mcp-rpc'
import type { Session } from '../../../server/utils/auth'
import type { BearerTeammate } from '../../../server/auth/oauth-bearer'
import { githubRepoFingerprint } from '../../../shared/projects/repo-fingerprint'
import { bindRepository, bindRepositoryByFingerprint, unbindRepository } from '../../../server/projects/repo-binding'
import { fetchProjectCopilotByRepository } from '../../../server/usage/project-copilot-by-repository'
import listHandler from '../../../server/api/v1/projects/[id]/repositories/index.get'
import bindHandler from '../../../server/api/v1/projects/[id]/repositories/index.post'
import unbindHandler from '../../../server/api/v1/projects/[id]/repositories/[bindingId].delete'

let t: TestDb
let regionA = ''
let regionB = ''
let ouA = ''
let ouB = ''
let managerA = ''
let managerB = ''
let memberA = ''
let adminA = ''
let adminB = ''
let projectA = ''
let projectB = ''
let enterpriseId = ''

const mkTeammate = async (oid: string, role: string, regionId: string, orgUnitId: string) => {
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: `oid-${oid}`, email: `${oid}@x.test`, displayName: oid, role, regionId, orgUnitId })
    .returning()
  return tm!.id
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [ra] = await t.db.insert(schema.region).values({ code: 'rb-a', displayName: 'RB A' }).returning()
  const [rb] = await t.db.insert(schema.region).values({ code: 'rb-b', displayName: 'RB B' }).returning()
  regionA = ra!.id
  regionB = rb!.id
  const mkOu = async (regionId: string, code: string) => {
    const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: code, code, displayName: code, unitType: 'bu', isCostOwningUnit: true }).returning()
    return ou!.id
  }
  ouA = await mkOu(regionA, 'rb_a')
  ouB = await mkOu(regionB, 'rb_b')
  managerA = await mkTeammate('rb-mgr-a', 'developer', regionA, ouA)
  managerB = await mkTeammate('rb-mgr-b', 'developer', regionB, ouB)
  memberA = await mkTeammate('rb-mem-a', 'developer', regionA, ouA)
  adminA = await mkTeammate('rb-adm-a', 'admin', regionA, ouA)
  adminB = await mkTeammate('rb-adm-b', 'admin', regionB, ouB)
  const mkProject = async (code: string, regionId: string, orgUnitId: string) => {
    const [p] = await t.db.insert(schema.project).values({ code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
    return p!.id
  }
  projectA = await mkProject('RB-A', regionA, ouA)
  projectB = await mkProject('RB-B', regionA, ouA)
  for (const [pid, tm, role] of [[projectA, managerA, 'manager'], [projectA, memberA, 'member'], [projectB, managerB, 'manager']] as const) {
    await t.db.insert(schema.projectAssignment).values({ projectId: pid, teammateId: tm, role, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
  }
  const [ent] = await t.db.insert(schema.providerEnterprise).values({ provider: 'github', externalId: 'rb-ent', displayName: 'rb-ent', reconciliationMode: 'reconciled' }).returning()
  enterpriseId = ent!.id
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

// why(invariant): a plain member may bind only a repository one of their own sessions reported.
const reportRepo = async (teammateId: string, repository: string) => {
  const [i] = await t.client<{ instance_id: string }[]>`
    INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, attestation_state)
    VALUES (gen_random_uuid(), 'oid-report', ${teammateId}::uuid, 'claude-code', ${regionA}::uuid, ${ouA}::uuid, 'confirmed')
    RETURNING instance_id::text`
  await t.client`INSERT INTO session_instance_report (claude_session_id, instance_id, repo_fingerprint)
    VALUES (gen_random_uuid()::text, ${i!.instance_id}::uuid, ${githubRepoFingerprint(repository)})`
}

beforeEach(async () => {
  await t.client`DELETE FROM session_instance_report`
  await t.client`DELETE FROM copilot_repo_spend`
  await t.client`DELETE FROM repo_project_map`
  // why(invariant): audit_event is append-only, so a test reads only the rows written after its own start instead of clearing the table.
  const [c] = await t.client<{ now: string }[]>`SELECT clock_timestamp()::text AS now`
  auditSince = c!.now
})

const sessionOf = (teammateId: string, role: string, regionId: string): Session => ({ teammateId, email: 'x@x.test', displayName: 'X', role, regionId, orgPath: 'x' }) as unknown as Session

function ev(as: Session, opts: { method: string; id: string; bindingId?: string; body?: unknown }) {
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: { id: opts.id, ...(opts.bindingId ? { bindingId: opts.bindingId } : {}) } },
    node: {
      req: { method: opts.method, url: '/x', body: opts.body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return headers } },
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
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], as)
  return e as never
}

type Handler = (e: never) => Promise<unknown>
const bind = (as: Session, id: string, repository: string) => (bindHandler as Handler)(ev(as, { method: 'POST', id, body: { repository } })) as Promise<{ created: boolean; binding: { id: string; repository: string; bound_at: string; bound_by_name: string | null } }>
const unbind = (as: Session, id: string, bindingId: string) => (unbindHandler as Handler)(ev(as, { method: 'DELETE', id, bindingId }))
const statusOf = async (p: Promise<unknown>) => {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode
  }
}
const mgrA = () => sessionOf(managerA, 'developer', regionA)
let auditSince = ''
const audit = (type: string) => t.client<{ subject_id: string; payload: Record<string, unknown>; actor_teammate_id: string }[]>`SELECT subject_id::text, payload, actor_teammate_id::text FROM audit_event WHERE event_type = ${type} AND ts_recorded > ${auditSince}::timestamptz ORDER BY ts_recorded`

describe('binding a repository (routes)', () => {
  it("a project's manager binds one, written with the exact instant, the binder, the fingerprint and the readable name; and one audit row", async () => {
    const out = await bind(mgrA(), projectA, 'https://github.com/Acme/Web-App.git')
    expect(out.created).toBe(true)
    expect(out.binding).toMatchObject({ repository: 'Acme/Web-App', bound_by_name: 'rb-mgr-a' })
    const rows = await t.client<{ repo_fingerprint: string; bound_by: string; effective_from: string | Date; effective_to: Date | null; repo_provider: string }[]>`SELECT * FROM repo_project_map WHERE project_id = ${projectA}::uuid`
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ repo_fingerprint: githubRepoFingerprint('acme/web-app'), bound_by: managerA, effective_to: null, repo_provider: 'github' })
    expect(new Date(rows[0]!.effective_from).getTime()).toBe(new Date(out.binding.bound_at).getTime())
    const events = await audit('project-repo-bound')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ subject_id: projectA, actor_teammate_id: managerA })
    expect(events[0]!.payload).toMatchObject({ repository: 'Acme/Web-App', project_code: 'RB-A', fingerprint: githubRepoFingerprint('acme/web-app') })
  })

  it('the same repository written another way binds to the same fingerprint, and a repeat on the same project changes nothing', async () => {
    await bind(mgrA(), projectA, 'git@github.com:acme/web-app.git')
    const again = await bind(mgrA(), projectA, 'acme/WEB-APP')
    expect(again.created).toBe(false)
    expect(await t.client`SELECT 1 FROM repo_project_map`).toHaveLength(1)
    expect(await audit('project-repo-bound')).toHaveLength(1)
  })

  it('an admin of the project region binds; an admin of another region and someone not on the project get 403', async () => {
    expect((await bind(sessionOf(adminA, 'admin', regionA), projectA, 'acme/one')).created).toBe(true)
    expect(await statusOf(bind(sessionOf(adminB, 'admin', regionB), projectA, 'acme/two'))).toBe(403)
    expect(await statusOf(bind(sessionOf(managerB, 'developer', regionB), projectA, 'acme/two'))).toBe(403)
    expect(await t.client`SELECT 1 FROM repo_project_map`).toHaveLength(1)
  })

  it('a plain member binds a repository nobody has bound, for everyone, and cannot list, change or remove one', async () => {
    const member = () => sessionOf(memberA, 'developer', regionA)
    // why(security): a repository only someone else worked in is not theirs to claim.
    await reportRepo(managerA, 'acme/member-repo')
    await expect(bind(member(), projectA, 'acme/member-repo')).rejects.toMatchObject({ statusCode: 403, data: { detail: expect.stringContaining('your own TokenScope sessions') } })
    expect(await t.client`SELECT 1 FROM repo_project_map`).toHaveLength(0)
    await reportRepo(memberA, 'acme/member-repo')
    const out = await bind(member(), projectA, 'https://github.com/Acme/Member-Repo.git')
    expect(out.created).toBe(true)
    expect(out.binding).toMatchObject({ repository: 'Acme/Member-Repo', bound_by_name: 'rb-mem-a' })
    expect(await audit('project-repo-bound')).toHaveLength(1)
    await expect(bind(sessionOf(managerB, 'developer', regionA), projectB, 'acme/member-repo')).rejects.toMatchObject({ statusCode: 409, data: { detail: expect.stringContaining('RB-A') } })
    expect(await statusOf(unbind(member(), projectA, out.binding.id))).toBe(403)
    expect(await statusOf((listHandler as Handler)(ev(member(), { method: 'GET', id: projectA })))).toBe(403)
    expect(await t.client`SELECT 1 FROM repo_project_map WHERE effective_to IS NULL`).toHaveLength(1)
  })

  it('a member of another project cannot bind to this one', async () => {
    expect(await statusOf(bind(sessionOf(managerB, 'developer', regionA), projectA, 'acme/not-mine'))).toBe(403)
    expect(await t.client`SELECT 1 FROM repo_project_map`).toHaveLength(0)
  })

  it('refuses something that is not a repository with 400', async () => {
    expect(await statusOf(bind(mgrA(), projectA, 'not a repo'))).toBe(400)
  })

  it('a repository bound to another project is refused with 409 naming that project, until its manager removes it', async () => {
    const first = await bind(sessionOf(managerB, 'developer', regionA), projectB, 'acme/shared')
    const refused = bind(mgrA(), projectA, 'https://github.com/acme/shared')
    await expect(refused).rejects.toMatchObject({ statusCode: 409, data: { detail: expect.stringContaining('RB-B') } })
    expect(await t.client`SELECT 1 FROM repo_project_map WHERE project_id = ${projectA}::uuid`).toHaveLength(0)

    expect(await statusOf(unbind(mgrA(), projectB, first.binding.id))).toBe(403)
    await unbind(sessionOf(managerB, 'developer', regionA), projectB, first.binding.id)
    expect((await bind(mgrA(), projectA, 'acme/shared')).created).toBe(true)
    const rows = await t.client<{ project_id: string; effective_to: Date | null }[]>`SELECT project_id::text, effective_to FROM repo_project_map ORDER BY effective_from`
    expect(rows.map((r) => [r.project_id, r.effective_to === null])).toEqual([[projectB, false], [projectA, true]])
  })

  it('an admin of the first project region can also remove it, and each removal is audited', async () => {
    const b = await bind(sessionOf(managerB, 'developer', regionA), projectB, 'acme/shared')
    await unbind(sessionOf(adminA, 'admin', regionA), projectB, b.binding.id)
    const events = await audit('project-repo-unbound')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ subject_id: projectB, actor_teammate_id: adminA })
    const [row] = await t.client<{ unbound_by: string; effective_to: Date }[]>`SELECT unbound_by::text, effective_to FROM repo_project_map`
    expect(row!.unbound_by).toBe(adminA)
  })

  it("one project's binding id cannot be removed through another project", async () => {
    const b = await bind(mgrA(), projectA, 'acme/mine')
    expect(await statusOf(unbind(sessionOf(managerB, 'developer', regionA), projectB, b.binding.id))).toBe(404)
    expect(await t.client`SELECT 1 FROM repo_project_map WHERE effective_to IS NULL`).toHaveLength(1)
  })

  it('lists live bindings to managers and admins only, and not removed ones', async () => {
    const a = await bind(mgrA(), projectA, 'acme/keep')
    const b = await bind(mgrA(), projectA, 'acme/drop')
    await unbind(mgrA(), projectA, b.binding.id)
    const out = (await (listHandler as Handler)(ev(mgrA(), { method: 'GET', id: projectA }))) as { repositories: { id: string }[] }
    expect(out.repositories.map((r) => r.id)).toEqual([a.binding.id])
    expect(await statusOf((listHandler as Handler)(ev(sessionOf(memberA, 'developer', regionA), { method: 'GET', id: projectA })))).toBe(403)
  })
})

describe('By repository reads whole UTC months from the binding', () => {
  const spend = (month: string, repoKey: string, net: number) =>
    t.client`INSERT INTO copilot_repo_spend (month, provider_enterprise_id, organization_name, repository_name, repo_key, repo_fingerprint, sku, net_usd, gross_usd, item_count)
             VALUES (${month}::date, ${enterpriseId}::uuid, 'acme', ${repoKey}, ${repoKey}, ${githubRepoFingerprint(repoKey)}, 'Copilot AI Credits', ${net}, ${net}, 1)`
  const window = { startIso: '2026-01-01T00:00:00Z', endIso: '2027-01-01T00:00:00Z' }

  it('a bound repository shows spend for the months it was bound the whole of, and not for the month it was bound or unbound in', async () => {
    const b = await bind(mgrA(), projectA, 'acme/web')
    await t.client`UPDATE repo_project_map SET effective_from = '2026-03-10T08:00:00Z' WHERE id = ${b.binding.id}::uuid`
    for (const m of ['2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01', '2026-06-01']) await spend(m, 'acme/web', 10)
    await unbind(mgrA(), projectA, b.binding.id)
    await t.client`UPDATE repo_project_map SET effective_to = '2026-06-15T00:00:00Z' WHERE id = ${b.binding.id}::uuid`
    const res = await fetchProjectCopilotByRepository(t.db as never, projectA, window, '2026-12-11', true)
    expect(res.lines.map((l) => [l.month, l.repository, l.cost_usd])).toEqual([
      ['2026-05-01', 'acme/web', '10.00'],
      ['2026-04-01', 'acme/web', '10.00'],
    ])
  })

  it('a month still filling is not shown even while the binding is open', async () => {
    const b = await bind(mgrA(), projectA, 'acme/web')
    await t.client`UPDATE repo_project_map SET effective_from = '2026-03-10T08:00:00Z' WHERE id = ${b.binding.id}::uuid`
    for (const m of ['2026-04-01', '2026-05-01']) await spend(m, 'acme/web', 10)
    const open = await fetchProjectCopilotByRepository(t.db as never, projectA, window, '2026-05-30', true)
    expect(open.lines.map((l) => l.month)).toEqual(['2026-04-01'])
    const done = await fetchProjectCopilotByRepository(t.db as never, projectA, window, '2026-05-31', true)
    expect(done.lines.map((l) => l.month)).toEqual(['2026-05-01', '2026-04-01'])
  })

  it('an unbound repository, or one bound to another project, shows nothing', async () => {
    await bind(sessionOf(managerB, 'developer', regionA), projectB, 'acme/other')
    await spend('2026-05-01', 'acme/other', 5)
    await spend('2026-05-01', 'acme/unbound', 5)
    await bind(mgrA(), projectA, 'acme/web')
    const res = await fetchProjectCopilotByRepository(t.db as never, projectA, window, '2026-12-11', true)
    expect(res).toEqual({ bound_repositories: 1, lines: [] })
  })
})

describe('bind_repo and unbind_repo (MCP tools)', () => {
  const bearer = (teammateId: string, role: string, regionId: string, scope = 'tokenscope.read tokenscope.tag'): BearerTeammate => ({
    teammateId, email: 'x@x.test', displayName: 'X', role, regionId, orgPath: 'x', scope, instanceId: null, clientId: null,
  }) as unknown as BearerTeammate
  const call = async (b: BearerTeammate, name: string, args: Record<string, unknown>) => {
    const client = await connectDirect(t.db as never, b)
    try {
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
      return { text: res.content[0]!.text, isError: res.isError === true }
    } finally {
      await client.close()
    }
  }

  it('a manager binds and unbinds with the same result and audit as the page', async () => {
    const bound = await call(bearer(managerA, 'developer', regionA), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })
    expect(bound.isError).toBe(false)
    expect(JSON.parse(bound.text)).toMatchObject({ created: true, binding: { repository: 'acme/web' } })
    expect(await audit('project-repo-bound')).toHaveLength(1)
    const removed = await call(bearer(managerA, 'developer', regionA), 'unbind_repo', { project: 'RB-A', repository: 'https://github.com/acme/web.git' })
    expect(removed.isError).toBe(false)
    expect(await audit('project-repo-unbound')).toHaveLength(1)
  })

  it('someone not on the project, another region admin and a caller without the tag scope are refused, binding nothing', async () => {
    expect((await call(bearer(managerB, 'developer', regionA), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })).isError).toBe(true)
    expect((await call(bearer(adminB, 'admin', regionB), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })).isError).toBe(true)
    expect((await call(bearer(managerA, 'developer', regionA, 'tokenscope.read'), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })).isError).toBe(true)
    expect(await t.client`SELECT 1 FROM repo_project_map`).toHaveLength(0)
  })

  it("a role lowered after consent is not trusted: the bearer's own admin copy does nothing", async () => {
    const res = await call(bearer(managerB, 'admin', regionA), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })
    expect(res.isError).toBe(true)
  })

  it('a member binds with the tool (bind for everyone) but cannot unbind', async () => {
    const refused = await call(bearer(memberA, 'developer', regionA), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused)).toContain('your own TokenScope sessions')
    await reportRepo(memberA, 'acme/web')
    const bound = await call(bearer(memberA, 'developer', regionA), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })
    expect(bound.isError).toBe(false)
    expect(JSON.parse(bound.text)).toMatchObject({ created: true, binding: { repository: 'acme/web', bound_by_name: 'rb-mem-a' } })
    const removed = await call(bearer(memberA, 'developer', regionA), 'unbind_repo', { project: 'RB-A', repository: 'acme/web' })
    expect(removed.isError).toBe(true)
    expect(await t.client`SELECT 1 FROM repo_project_map WHERE effective_to IS NULL`).toHaveLength(1)
  })

  it('the 409 names the other project', async () => {
    await bind(sessionOf(managerB, 'developer', regionA), projectB, 'acme/web')
    const res = await call(bearer(managerA, 'developer', regionA), 'bind_repo', { project: 'RB-A', repository: 'acme/web' })
    expect(res).toMatchObject({ isError: true })
    expect(res.text).toContain('RB-B')
  })
})

describe('a binding made from Home has no name until someone binds it by name', () => {
  const FP = githubRepoFingerprint('acme/from-home')

  it('binds by fingerprint with a null name, lists it, and a later bind by name fills the name without a second row', async () => {
    const a = await bindRepositoryByFingerprint(t.db as never, { projectId: projectA, fingerprint: FP, actor: { teammateId: memberA }, at: '2026-12-01T00:00:00Z' })
    expect(a.created).toBe(true)
    expect(a.binding.repository).toBeNull()
    const [row] = await t.client<{ repo_full_name: string | null; repo_fingerprint: string }[]>`SELECT * FROM repo_project_map`
    expect(row).toMatchObject({ repo_full_name: null, repo_fingerprint: FP })
    const again = await bindRepositoryByFingerprint(t.db as never, { projectId: projectA, fingerprint: FP, actor: { teammateId: memberA }, at: '2026-12-02T00:00:00Z' })
    expect(again.created).toBe(false)

    const named = await bind(mgrA(), projectA, 'https://github.com/acme/from-home.git')
    expect(named.created).toBe(false)
    expect(named.binding.repository).toBe('acme/from-home')
    expect(await audit('project-repo-bound')).toHaveLength(2)
    const rows = await t.client<{ repo_full_name: string | null; repo_provider: string; effective_from: string }[]>`SELECT repo_full_name, repo_provider, effective_from::text AS effective_from FROM repo_project_map`
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ repo_full_name: 'acme/from-home', repo_provider: 'github' })
    expect(new Date(rows[0]!.effective_from).toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('a nameless binding is refused for another project with a 409 that still names the holder, and lists for the manager', async () => {
    await bindRepositoryByFingerprint(t.db as never, { projectId: projectA, fingerprint: FP, actor: { teammateId: memberA }, at: '2026-12-01T00:00:00Z' })
    await expect(bind(sessionOf(managerB, 'developer', regionA), projectB, 'acme/from-home')).rejects.toMatchObject({ statusCode: 409, data: { detail: expect.stringContaining('RB-A') } })
    const listed = (await (listHandler as Handler)(ev(mgrA(), { method: 'GET', id: projectA }))) as { repositories: { repository: string | null }[] }
    expect(listed.repositories).toEqual([expect.objectContaining({ repository: null })])
  })

  it('refuses a value that is not a fingerprint', async () => {
    await expect(bindRepositoryByFingerprint(t.db as never, { projectId: projectA, fingerprint: 'nope', actor: { teammateId: memberA }, at: '2026-12-01T00:00:00Z' })).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('binding history never overlaps', () => {
  it('a bind whose captured instant is earlier than the last removal starts at that removal, so the two projects never share a moment', async () => {
    const actor = { teammateId: managerA }
    const first = await bindRepository(t.db as never, { projectId: projectA, repository: 'acme/web', actor, at: '2026-03-01T00:00:00Z' })
    await unbindRepository(t.db as never, { projectId: projectA, bindingId: first.binding.id, actor, at: '2026-03-20T10:00:00Z' })
    await bindRepository(t.db as never, { projectId: projectB, repository: 'acme/web', actor: { teammateId: managerB }, at: '2026-03-10T00:00:00Z' })
    const rows = await t.client<{ project_id: string; from: string; to: string | null }[]>`
      SELECT project_id::text, effective_from::text AS "from", effective_to::text AS "to" FROM repo_project_map ORDER BY effective_from`
    expect(rows).toHaveLength(2)
    expect(new Date(rows[1]!.from).getTime()).toBeGreaterThanOrEqual(new Date(rows[0]!.to!).getTime())
  })
})
