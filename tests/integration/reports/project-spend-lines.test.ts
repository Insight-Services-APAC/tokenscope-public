// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import { seedKnownOutcomeCompany, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { resetReportCache } from '../../../server/reporting/report-cache'
import type { Session } from '../../../server/utils/auth'
import { fetchBudgetSpendLines } from '../../../server/usage/budget-spend-lines'
import { completeProjectSpendByMonthActivity } from '../../../server/usage/project-agent-reads'
import { sql } from 'drizzle-orm'
import type { BudgetSpendLine, BudgetSpendLinesResponse } from '../../../shared/usage/budget-spend-lines'

import projectReport from '../../../server/api/v1/reports/project/[code].get'
import reportLines from '../../../server/api/v1/reports/project/[code]/spend-lines.get'
import meProject from '../../../server/api/v1/me/projects/[code]/index.get'
import meLines from '../../../server/api/v1/me/projects/[code]/spend-lines.get'

let t: TestDb
let ids: KnownOutcomeIds
let ccOwner = ''
let plainDev = ''
let orgWideAdminId = ''
let danaId = ''

const MONTH = 'month=2026-05'
const CODE = 'PROJ-DELIVERYX'

function ev(session: Session, query: string, params: Record<string, string>) {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, unknown> = {}
  const e = {
    method: 'GET',
    path: url,
    context: { params },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', origin: 'http://localhost:3450' }
        },
      },
      res: {
        statusCode: 200,
        getHeader: (k: string) => headers[k.toLowerCase()],
        setHeader: (k: string, v: unknown) => {
          headers[k.toLowerCase()] = v
        },
        removeHeader: (k: string) => {
          headers[k.toLowerCase()] = undefined
        },
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof projectReport>[0]
}

const sess = (teammateId: string, role: string, orgPath: string): Session =>
  ({
    teammateId,
    email: 'v@ko.test',
    displayName: 'V',
    role,
    regionId: ids.regionApac,
    orgPath,
    issuedAt: new Date().toISOString(),
  }) as unknown as Session
const ownerSess = () => sess(ccOwner, 'developer', 'apac.delivery')
const plainSess = () => sess(plainDev, 'developer', 'apac.cto')
const adminSess = () => sess(orgWideAdminId, 'platform-admin', 'apac.delivery')

const lines = (s: Session, query = MONTH, code = CODE) =>
  reportLines(ev(s, query, { code })) as unknown as Promise<BudgetSpendLinesResponse>
const mine = (s: Session, query = MONTH, code = CODE) =>
  meLines(ev(s, query, { code })) as unknown as Promise<BudgetSpendLinesResponse>
const page = (s: Session, query = MONTH) =>
  projectReport(ev(s, query, { code: CODE })) as unknown as Promise<{
    contribution: { named: { teammate_id: string; cost_usd: string }[]; remainder: { cost_usd: string } }
  }>
const sum = (ls: BudgetSpendLine[]) => ls.reduce((a, l) => a + Number(l.cost_usd), 0)
const sessionsOf = (b: BudgetSpendLinesResponse) => b.lines.filter((l) => l.kind === 'session')

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  resetReportCache()
  const c = t.client
  const mk = async (oid: string, email: string, unit: string) => {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${oid}, ${email}, ${email}, ${ids.regionApac}::uuid, ${unit}::uuid, true)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  ccOwner = await mk('oid-sl-owner', 'slowner@ko.test', ids.uApacDelivery)
  await c`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${ids.uApacDelivery}::uuid, ${ccOwner}::uuid)`
  plainDev = await mk('oid-sl-plain', 'slplain@ko.test', ids.uApacCto)
  orgWideAdminId = await mk('oid-sl-admin', 'sladmin@ko.test', ids.uApacDelivery)
  await grantReportAccess(c, orgWideAdminId)
  for (const tm of [ids.alice, ids.bob]) {
    await c`INSERT INTO project_assignment (project_id, teammate_id, role, effective)
      VALUES (${ids.projDeliveryx}::uuid, ${tm}::uuid, 'member', tstzrange('2020-01-01', NULL, '[)'))`
  }
  const [{ inst }] = await c<{ inst: string }[]>`SELECT instance_id::text AS inst FROM instance_attestation WHERE teammate_id = ${ids.bob}::uuid LIMIT 1`
  const conv = `conv-${ids.bob}-2026-05-06T00:00:00Z`
  await c`UPDATE attribution_record SET project_basis = 'person-tag', activity = 'feature-dev'
    WHERE claude_session_id = ${conv}`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, activity)
    VALUES (${inst}::uuid, ${ids.bob}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, ${ids.uApacDelivery}::uuid, ${ids.projDeliveryx}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'input', 80000, 40, 'tier-1', 'estimated', '2026-04-28T00:00:00Z'::timestamptz, ${conv}, 'feature-dev'),
           (${inst}::uuid, ${ids.bob}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, ${ids.uApacDelivery}::uuid, ${ids.projDeliveryx}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'output', 10000, 25, 'tier-1', 'estimated', '2026-05-06T02:00:00Z'::timestamptz, ${conv}, 'debugging')`
  const dana = await mk('oid-sl-dana', 'sldana@ko.test', ids.uApacCto)
  await c`INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
    VALUES (${dana}::uuid, '*', daterange('2026-05-01', '2026-06-01'), 'own-default', gen_random_uuid(),
            ${JSON.stringify([{ p: ids.projDeliveryx, pct: 60, b: 'own-default' }, { p: ids.projScholarship, pct: 40, b: 'own-default' }])}::jsonb)`
  const [{ dinst }] = await c<{ dinst: string }[]>`SELECT gen_random_uuid()::text AS dinst`
  await c`INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code, tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id, display_name)
    VALUES (${dinst}::uuid, 'oid-sl-dana', 'sldana@ko.test', ${dana}::uuid, 'h-dana', 'D', 'claude-code', 'hash-dana', '2026-01-01', ${ids.regionApac}::uuid, ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, 'Laptop')`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${dinst}::uuid, ${dana}::uuid, ${ids.regionApac}::uuid, ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, NULL,
            'claude-code', 'claude-sonnet-4-6', 'input', 1001, 100.01, 'tier-1', 'estimated', '2026-05-08T00:00:00Z'::timestamptz, 'conv-dana-ladder')`
  danaId = dana
  const [uu] = await c<{ id: string }[]>`INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, project_id, project_basis, source)
    VALUES (${ids.bob}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, '2026-05-10'::date, 'copilot-cli', 'code-review',
            77, 0, ${ids.projDeliveryx}::uuid, 'default-project', 'api-reconciled') RETURNING id::text AS id`
  await c`INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens) VALUES (${uu!.id}::uuid, 'gpt-5', 77, 0)`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 60_000)

describe('spend lines: the whole number, not only the sessions', () => {
  it('every line the viewer may see adds up to the people spend the project page shows', async () => {
    for (const s of [adminSess(), ownerSess()]) {
      const body = await lines(s)
      const p = await page(s)
      const named = p.contribution.named.reduce((a, r) => a + Number(r.cost_usd), 0)
      expect(body.more).toBe(false)
      expect(Number(body.total_usd)).toBeCloseTo(named, 2)
      expect(sum(body.lines)).toBeCloseTo(named, 2)
      expect(Number(body.listed_usd)).toBeCloseTo(named, 2)
    }
  })

  it('a session-only list would NOT reach the page: the Copilot billing day is a line of its own', async () => {
    const body = await lines(adminSess())
    const sessionsOnly = sum(sessionsOf(body))
    const p = await page(adminSess())
    const named = p.contribution.named.reduce((a, r) => a + Number(r.cost_usd), 0)
    expect(named - sessionsOnly).toBeCloseTo(77, 2)
    const bill = body.lines.find((l) => l.kind === 'source-day')!
    expect(bill).toMatchObject({ session_id: null, tool: 'copilot-cli', day: '2026-05-10', surface: 'code-review', source: 'provider-reconciled' })
    expect(bill.cost_usd).toBe('77.00')
    expect(bill.bases[0]!.basis).toBe('default-project')
    expect(bill.how).toBe('GitHub\'s usage report for slbob\'s seat (gross), Code review. The person\'s default for Copilot days with no repository'.replace('slbob', bill.display_name!))
  })

  it('the manager sees everyone in their scope and no one outside it', async () => {
    const body = await lines(ownerSess())
    const people = new Set(body.lines.map((l) => l.teammate_id))
    expect(people).toEqual(new Set([ids.bob]))
    const all = await lines(adminSess())
    expect(new Set(all.lines.map((l) => l.teammate_id))).toEqual(new Set([ids.alice, ids.bob, danaId]))
  })

  it('a session line splits its activities to its window cost, and shows its lifetime on the budget', async () => {
    const body = await lines(adminSess())
    const s = sessionsOf(body).find((l) => l.teammate_id === ids.bob && l.activities.length === 2)!
    expect(s.cost_usd).toBe('325.00')
    expect(s.activities.reduce((a, x) => a + Number(x.cost_usd), 0)).toBeCloseTo(Number(s.cost_usd), 2)
    expect(s.activities.map((a) => a.activity).sort()).toEqual(['debugging', 'feature-dev'])
    expect(s.lifetime_cost_usd).toBe('365.00')
    expect(s.bases[0]!.basis).toBe('person-tag')
    expect(s.first_at).toBe('2026-05-06T00:00:00Z')
    expect(s.last_at).toBe('2026-05-06T02:00:00Z')
  })

  it('lines are sorted by window cost, largest first', async () => {
    const body = await lines(adminSess())
    const costs = body.lines.map((l) => Number(l.cost_usd))
    expect(costs).toEqual([...costs].sort((a, b) => b - a))
  })

  it('one person, newest first: exactly their lines and their total', async () => {
    const all = await lines(adminSess())
    const bob = await lines(adminSess(), `${MONTH}&person=${ids.bob}`)
    const theirs = all.lines.filter((l) => l.teammate_id === ids.bob)
    expect(bob.lines.map((l) => l.key).sort()).toEqual(theirs.map((l) => l.key).sort())
    expect(Number(bob.total_usd)).toBeCloseTo(sum(theirs), 2)
    const days = bob.lines.map((l) => (l.last_at ?? l.day ?? '').slice(0, 10))
    expect(days).toEqual([...days].sort().reverse())
    expect(days[0]).toBe('2026-05-10')
  })

  it("opening someone else's lines through the report is recorded every time; your own, and the whole list, are not", async () => {
    const seen = async () => Number((await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'report-teammate-viewed' AND payload->>'project_id' = ${ids.projDeliveryx}`)[0]!.n)
    const before = await seen()
    await lines(adminSess(), `${MONTH}&person=${ids.bob}`)
    await lines(adminSess(), `${MONTH}&person=${ids.bob}`)
    expect(await seen()).toBe(before + 2)
    await lines(adminSess())
    await lines(adminSess(), `${MONTH}&person=${orgWideAdminId}`)
    expect(await seen()).toBe(before + 2)
  })

  it('asking for a person never shows more than the viewer already sees', async () => {
    const outside = await lines(ownerSess(), `${MONTH}&person=${ids.alice}`)
    expect(outside).toMatchObject({ lines: [], total_usd: '0.00' })
    const asBob = sess(ids.bob, 'developer', 'apac.delivery')
    expect(await mine(asBob, `${MONTH}&person=${ids.alice}`)).toMatchObject({ lines: [], total_usd: '0.00', viewer: 'self' })
    const own = await mine(asBob, `${MONTH}&person=${ids.bob}`)
    expect(own.total_usd).toBe((await mine(asBob)).total_usd)
    expect(own.lines.length).toBeGreaterThan(0)
    await expect(lines(adminSess(), `${MONTH}&person=bob`)).rejects.toMatchObject({ statusCode: 400 })
  })

  it("a scoped manager who is also the budget's project manager sees everyone on it, even outside their scope", async () => {
    const before = await lines(ownerSess())
    expect(before.lines.some((l) => l.teammate_id === ids.alice)).toBe(false)
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, role, effective)
      VALUES (${ids.projDeliveryx}::uuid, ${ccOwner}::uuid, 'manager', tstzrange('2020-01-01', NULL, '[)'))`
    try {
      const after = await lines(ownerSess())
      expect(after.lines.some((l) => l.teammate_id === ids.alice)).toBe(true)
      expect(sum(after.lines)).toBeCloseTo(sum((await lines(adminSess())).lines), 2)
    } finally {
      await t.client`DELETE FROM project_assignment WHERE project_id = ${ids.projDeliveryx}::uuid AND teammate_id = ${ccOwner}::uuid`
    }
  })

  it('a person outside the admission gets the project report\'s refusal, identical to a missing code', async () => {
    const a = await lines(plainSess()).catch((e: { statusCode: number; data: unknown }) => e)
    const b = await lines(plainSess(), MONTH, 'NO-SUCH-PROJECT').catch((e: { statusCode: number; data: unknown }) => e)
    const c = await page(plainSess()).catch((e: { statusCode: number; data: unknown }) => e)
    expect((a as { statusCode: number }).statusCode).toBe(403)
    expect((c as { statusCode: number }).statusCode).toBe(403)
    expect(JSON.stringify((a as { data: unknown }).data)).toBe(JSON.stringify((b as { data: unknown }).data))
    const out = await lines(ownerSess(), MONTH, 'PROJ-EMEA').catch((e: { statusCode: number }) => e)
    expect((out as { statusCode: number }).statusCode).toBe(403)
  })
})

describe('spend lines: a person own default', () => {
  it('places its share of a row with no project on the line, and the line is still part of the page total', async () => {
    const body = await lines(adminSess())
    const l = sessionsOf(body).find((x) => x.teammate_id === danaId)!
    expect(l.cost_usd).toBe('60.01')
    expect(l.bases[0]!.basis).toBe('default')
    expect(l.how).toBe("The person's default budget")
    const p = await page(adminSess())
    expect(Number(body.total_usd)).toBeCloseTo(p.contribution.named.reduce((a, r) => a + Number(r.cost_usd), 0), 2)
  })

  it("leaves the share off on the budget's end day itself: an end at 8 May 00:00 has 7 May as its last day", async () => {
    try {
      await t.client`UPDATE project SET end_date = '2026-05-08T00:00:00Z' WHERE id = ${ids.projDeliveryx}::uuid`
      resetReportCache()
      expect(sessionsOf(await lines(adminSess())).find((x) => x.teammate_id === danaId)).toBeUndefined()
      await t.client`UPDATE project SET end_date = '2026-05-08T00:00:00.000001Z' WHERE id = ${ids.projDeliveryx}::uuid`
      resetReportCache()
      expect(sessionsOf(await lines(adminSess())).find((x) => x.teammate_id === danaId)!.cost_usd).toBe('60.01')
    } finally {
      await t.client`UPDATE project SET end_date = NULL WHERE id = ${ids.projDeliveryx}::uuid`
      await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = ${'project-end:' + ids.projDeliveryx}`
      resetReportCache()
    }
  })
})

describe('spend lines: the member endpoint', () => {
  it('returns only the caller\'s own lines, with no person on them', async () => {
    const bob = await mine(sess(ids.bob, 'developer', 'apac.delivery'))
    expect(bob.lines.length).toBeGreaterThan(0)
    for (const l of bob.lines) {
      expect(l.teammate_id).toBeUndefined()
      expect(l.display_name).toBeUndefined()
    }
    expect(sum(bob.lines)).toBeCloseTo(300 + 25 + 77, 2)
    expect(bob.lines.find((l) => l.kind === 'source-day')!.how).toBe('GitHub\'s usage report for your seat (gross), Code review. Your default for Copilot days with no repository')
    const alice = await mine(sess(ids.alice, 'developer', 'apac.cto'))
    expect(sum(alice.lines)).toBeCloseTo(250, 2)
  })

  it('a plain member sees only their own lines and is told so', async () => {
    const alice = await mine(sess(ids.alice, 'developer', 'apac.cto'))
    expect(JSON.stringify(alice)).not.toContain(ids.bob)
    expect(alice.viewer).toBe('self')
  })

  it("the budget's project manager sees everyone's lines on it, by name, so they can chase a misplaced session", async () => {
    await t.client`UPDATE project_assignment SET role = 'manager' WHERE project_id = ${ids.projDeliveryx}::uuid AND teammate_id = ${ids.alice}::uuid`
    try {
      const pm = await mine(sess(ids.alice, 'developer', 'apac.cto'))
      expect(pm.viewer).toBe('manager')
      const people = new Set(pm.lines.map((l) => l.teammate_id))
      expect(people).toContain(ids.bob)
      expect(people).toContain(ids.alice)
      expect(pm.lines.every((l) => typeof l.display_name === 'string')).toBe(true)
      expect(sum(pm.lines)).toBeCloseTo(sum((await lines(adminSess())).lines), 2)
      const bob = await mine(sess(ids.bob, 'developer', 'apac.delivery'))
      expect(bob.viewer).toBe('self')
      expect(JSON.stringify(bob)).not.toContain(ids.alice)
    } finally {
      await t.client`UPDATE project_assignment SET role = 'member' WHERE project_id = ${ids.projDeliveryx}::uuid AND teammate_id = ${ids.alice}::uuid`
    }
  })

  it('a non-member gets the 404 of a missing code', async () => {
    const a = await mine(plainSess()).catch((e: { statusCode: number; data: unknown }) => e)
    const b = await mine(plainSess(), MONTH, 'NO-SUCH-PROJECT').catch((e: { statusCode: number; data: unknown }) => e)
    expect((a as { statusCode: number }).statusCode).toBe(404)
    expect(JSON.stringify((a as { data: unknown }).data)).toBe(JSON.stringify((b as { data: unknown }).data))
  })
})

describe('spend lines: a Copilot day split by surface', () => {
  const copilotRows = (day: string) => (b: BudgetSpendLinesResponse) => b.lines.filter((l) => l.kind === 'source-day' && l.day === day)

  beforeAll(async () => {
    const c = t.client
    const put = (tm: string, unit: string, surface: string, usd: number, project: string | null, basis: string | null) =>
      c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, project_id, project_basis, source)
        VALUES (${tm}::uuid, ${ids.regionApac}::uuid, ${unit}::uuid, '2026-05-12'::date, 'copilot-cli', ${surface}, ${usd}, 0, ${project}::uuid, ${basis}, 'api-reconciled')`
    await put(ids.bob, ids.uApacDelivery, 'code-review', 77, ids.projDeliveryx, 'default-project')
    await put(ids.bob, ids.uApacDelivery, 'interactive', 23, ids.projDeliveryx, 'default-project')
    await put(danaId, ids.uApacCto, 'code-review', 10.01, null, null)
    await put(danaId, ids.uApacCto, 'interactive', 10.01, null, null)
    const day = (d: string, tool: string, surface: string, usd: number, activity: string | null) =>
      c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, project_id, project_basis, activity, source)
        VALUES (${ids.bob}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, ${d}::date, ${tool}, ${surface}, ${usd}, 0, ${ids.projDeliveryx}::uuid, 'default-project', ${activity}, 'api-reconciled')`
    await day('2026-05-13', 'copilot-cli', 'code-review', 0.006, 'review')
    await day('2026-05-13', 'copilot-cli', 'interactive', 0.006, 'build')
    await day('2026-05-14', 'copilot-cli', 'code-review', 50, null)
    await day('2026-05-14', 'copilot-cli', 'interactive', 50, null)
    await day('2026-05-15', 'copilot-cli', 'code-review', 45, null)
    await day('2026-05-15', 'copilot-cli', 'interactive', 45, null)
    await day('2026-05-14', 'claude-code', 'interactive', 80, null)
  })

  it('two surface amounts under a cent, in different activities, are not each rounded up past the day', async () => {
    const day = copilotRows('2026-05-13')(await lines(adminSess())).filter((l) => l.teammate_id === ids.bob)
    expect(day.map((l) => l.surface).sort()).toEqual(['code-review', 'interactive'])
    expect(day.reduce((n, l) => n + Math.round(Number(l.cost_usd) * 100), 0)).toBe(1)
  })

  it('a cut list keeps the largest lines: a day split in two does not push an unsplit larger line out', async () => {
    const out = await t.db.transaction(async (tx) =>
      fetchBudgetSpendLines(
        tx as never,
        ids.projDeliveryx,
        { window: { startIso: '2026-05-14T00:00:00.000Z', endIso: '2026-05-16T00:00:00.000Z' }, viewerId: ids.bob, selfOnly: true, peopleGrant: false, inScope: sql`TRUE` },
        1,
      ),
    )
    expect(out.more).toBe(true)
    expect(out.lines).toHaveLength(1)
    expect(out.lines[0]).toMatchObject({ tool: 'claude-code', cost_usd: '80.00' })
  })

  it('a day tagged to the budget is one line per surface, each with its own amount and label', async () => {
    const bob = copilotRows('2026-05-12')(await lines(adminSess())).filter((l) => l.teammate_id === ids.bob)
    expect(bob.map((l) => [l.surface, l.surface_label, l.cost_usd])).toEqual([
      ['code-review', 'Code review', '77.00'],
      ['interactive', 'CLI / IDE', '23.00'],
    ])
    expect(bob.every((l) => !String(l.surface).includes(','))).toBe(true)
  })

  it('a day placed by the default is split by surface, and its cents add to the line the day was', async () => {
    const dana = copilotRows('2026-05-12')(await lines(adminSess())).filter((l) => l.teammate_id === danaId)
    expect(dana.map((l) => l.surface).sort()).toEqual(['code-review', 'interactive'])
    expect(dana.reduce((n, l) => n + Math.round(Number(l.cost_usd) * 100), 0)).toBe(1201)
  })

  it('the lines still add up to the people spend the project page shows, to the cent', async () => {
    const body = await lines(adminSess())
    const p = await page(adminSess())
    const named = p.contribution.named.reduce((a, r) => a + Number(r.cost_usd), 0)
    expect(body.more).toBe(false)
    expect(sum(body.lines)).toBeCloseTo(named, 2)
    expect(Number(body.total_usd)).toBeCloseTo(named, 2)
  })
})

describe('spend lines: usage with no price', () => {
  const DAY = '2026-05-20'
  const conv = (k: string) => `conv-unpriced-${k}`

  beforeAll(async () => {
    const [{ inst }] = await t.client<{ inst: string }[]>`SELECT instance_id::text AS inst FROM instance_attestation WHERE teammate_id = ${ids.bob}::uuid LIMIT 1`
    const put = (k: string, tool: string, usd: number, priced: boolean, activity: string | null, hour: string, day = DAY) =>
      t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, activity, metadata)
        VALUES (${inst}::uuid, ${ids.bob}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, ${ids.uApacDelivery}::uuid, ${ids.projDeliveryx}::uuid,
                ${tool}, 'm', 'input', 1000, ${usd}, 'tier-1', 'estimated', ${`${day}T${hour}:00:00Z`}::timestamptz, ${conv(k)}, ${activity},
                ${JSON.stringify(priced ? {} : { cost_availability: 'rate-unavailable' })}::text::jsonb)`
    await put('part', 'codex', 4.109, true, 'feature-dev', '01')
    await put('part', 'codex', 0, false, 'debugging', '02')
    await put('none', 'codex', 0, false, null, '03')
    await put('tiny', 'claude-code', 0.004, true, null, '04')
    for (const [i, usd] of [0.01, 0.006, 0.006, 0.006, 0.004].entries()) await put(`small${i}`, 'claude-code', usd, true, null, `0${i}`, '2026-02-10')
    resetReportCache()
  })
  afterAll(async () => {
    await t.client`DELETE FROM attribution_record WHERE claude_session_id LIKE 'conv-unpriced-%'`
    resetReportCache()
  })

  it('a session part priced is a floor rounded down, one with no price says so, and a cost under a cent is not zero', async () => {
    const body = await lines(adminSess())
    const of = (k: string) => body.lines.find((l) => l.key === conv(k))!
    expect(of('part')).toMatchObject({ cost_usd: '4.10', unpriced: true, under_cent: false, lifetime_cost_usd: '4.10', lifetime_unpriced: true })
    expect(of('part').activities).toEqual([
      { activity: 'feature-dev', cost_usd: '4.10', exact_usd: '4.109000', unpriced: false },
      { activity: 'debugging', cost_usd: '0.00', exact_usd: '0.000000', unpriced: true },
    ])
    expect(of('none')).toMatchObject({ cost_usd: '0.00', unpriced: true, under_cent: false })
    expect(of('tiny')).toMatchObject({ cost_usd: '0.00', unpriced: false, under_cent: true })
    expect(body.total_unpriced).toBe(true)
  })

  it('the total says it is a floor on both routes, and not in a month with no such usage', async () => {
    expect((await mine(sess(ids.bob, 'developer', 'apac.delivery'))).total_unpriced).toBe(true)
    expect((await mine(sess(ids.alice, 'developer', 'apac.cto'))).total_unpriced).toBe(false)
    const april = await lines(adminSess(), 'month=2026-04')
    expect(april.total_unpriced).toBe(false)
    expect(april.lines.every((l) => !l.unpriced && !l.under_cent)).toBe(true)
  })

  it('sessions under a cent each count in the listed sum and the total', async () => {
    const body = await lines(adminSess(), 'month=2026-02')
    expect(body.lines.map((l) => l.cost_usd)).toEqual(['0.01', '0.01', '0.01', '0.01', '0.00'])
    expect(body).toMatchObject({ listed_usd: '0.03', total_usd: '0.03', total_unpriced: false })
  })

  it('on both project pages a person says whether their own amount is a floor', async () => {
    type Stated = { cost_usd: string; lower_bound?: true }
    const report = async () => (await projectReport(ev(adminSess(), MONTH, { code: CODE }))) as unknown as { contribution: { named: (Stated & { teammate_id: string })[] } }
    const own = async (s: Session) => (await meProject(ev(s, MONTH, { code: CODE }) as never)) as unknown as { team: { members: (Stated & { teammate_id: string })[]; others: Stated | null } }
    const bobSess = sess(ids.bob, 'developer', 'apac.delivery')
    const before = await report()
    const rowOf = (id: string) => before.contribution.named.find((r) => r.teammate_id === id)!
    expect(rowOf(ids.bob).lower_bound).toBe(true)
    expect(rowOf(ids.bob).cost_usd).toMatch(/^\d+\.\d\d$/)
    expect(rowOf(ids.alice)).not.toHaveProperty('lower_bound')
    const mineBefore = await own(bobSess)
    expect(mineBefore.team.members.find((m) => m.teammate_id === ids.bob)).toMatchObject({ lower_bound: true, cost_usd: rowOf(ids.bob).cost_usd })
    expect(mineBefore.team.others).toBeNull()
  })

  it('the agents section reads the same months as a lower bound', async () => {
    const live = await completeProjectSpendByMonthActivity(t.db as never, ids.projDeliveryx, { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' })
    expect(live.lowerBoundMonths).toEqual(['2026-05'])
  })
})

describe('spend lines: Microsoft 365 credits with no price', () => {
  beforeAll(async () => {
    await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false) ON CONFLICT (key) DO UPDATE SET m365_copilot = true`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000d0365', 'Fixture') ON CONFLICT DO NOTHING`
    await t.client`DELETE FROM m365_price WHERE kind = 'credit'`
    await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits, project_id, project_basis, source)
      VALUES (${ids.bob}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, '2026-03-10', 'm365-copilot', 12, 0, 1200, ${ids.projDeliveryx}::uuid, 'default-project', 'api-reconciled')`
    resetReportCache()
  })

  it("a person's lines say they are a floor", async () => {
    const body = await lines(adminSess(), 'month=2026-03')
    expect(body.total_unpriced).toBe(true)
    expect(body.lines.some((l) => l.unpriced)).toBe(true)
  })
})
