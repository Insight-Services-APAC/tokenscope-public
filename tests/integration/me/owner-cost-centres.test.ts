// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import handler, { OWNER_PROJECT_ROW_CAP } from '../../../server/api/v1/me/cost-centres.get'
import { buildUsageRollup } from '../helpers/usage-rollup'

let t: TestDb
let regionId = ''
let ccId = ''
let ccX = ''
let ccF = ''
let ccZ = ''
let ownerId = ''
let philId = ''
let projId = ''
let projX = ''
let projF = ''

const now = new Date()
const currentMonth = now.toISOString().slice(0, 7)
const monthStartIso = new Date(
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
).toISOString()
const nextMonthStartIso = new Date(
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
).toISOString()
const futureThisMonthIso = new Date(
  Math.min(now.getTime() + 3_600_000, Date.parse(nextMonthStartIso) - 1_000),
).toISOString()
const prevMonth = (() => {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
  return d.toISOString().slice(0, 7)
})()
const prevMonthDayIso = `${prevMonth}-05T00:00:00.000Z`
const futureToDate = new Date(now.getTime() + 10 * 86_400_000).toISOString().slice(0, 10)
const monthStartDate = monthStartIso.slice(0, 10)
const todayDate = now.toISOString().slice(0, 10)

const ev = (session: Session, query = '') => {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof handler>[0]
}

const ownerSession = (): Session =>
  ({
    teammateId: ownerId,
    email: 'owner@a.test',
    displayName: 'Owner',
    role: 'developer',
    regionId,
    orgPath: 'a',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

interface ProjectRow {
  code: string
  mtd_cost_usd: string
  allocation_usd: string
  utilisation: number | null
  projected_exhaustion_date: string | null
  velocity: { current_week_usd: string; is_flagged: boolean } | null
}
interface CardRow {
  code: string
  project_count: number
  mtd_cost_usd: string
  allocation_usd: string
  reconciliation: {
    burn_usd: string
    ingest_only_usd: string
    untagged_usd: string
    foreign_project_usd: string
    off_centre_usd: string
    member_untagged_usd: string
  }
  omitted_projects: { count: number; cost_usd: string; dormant_count: number }
  projects: ProjectRow[]
}
interface Resp {
  cost_centres: CardRow[]
  total: number
  window: { from: string; to: string; month: string | null; runs_to_now: boolean }
  totals_freshness?: { state: string; as_of: string | null } | null
}

const call = async (query = ''): Promise<Resp> =>
  (await handler(ev(ownerSession(), query))) as unknown as Resp
const cc = (r: Resp, code: string) => r.cost_centres.find((c) => c.code === code)!
const proj = (r: Resp) => cc(r, 'w').projects.find((p) => p.code === 'PROJ-W')!

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('rw', 'Region W')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='rw'`

  const mkUnit = async (path: string, code: string, name: string) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionId}::uuid, ${path}::ltree, ${code}, ${name}, 'bu', true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return r!.id
  }
  ccId = await mkUnit('w', 'w', 'Practice W')
  ccX = await mkUnit('x', 'x', 'Practice X')
  ccF = await mkUnit('f', 'f', 'Practice F')
  ccZ = await mkUnit('z', 'z', 'Practice Z')

  const mkTeammate = async (email: string, name: string, homeCou: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${name}, ${regionId}::uuid, ${homeCou}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  ownerId = await mkTeammate('owner@a.test', 'Owner', ccId)
  philId = await mkTeammate('phil@a.test', 'Phil', ccX)

  for (const id of [ccId, ccX, ccZ]) {
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${id}::uuid, ${ownerId}::uuid)`
  }

  const mkProject = async (code: string, name: string, cou: string, endDate: string | null = null) => {
    await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
      VALUES (${code}, 'hash-'||${code}, ${name}, 'billable', ${regionId}::uuid, ${cou}::uuid, ${endDate}::timestamptz)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
    return r!.id
  }
  projId = await mkProject('PROJ-W', 'Project W', ccId)
  projX = await mkProject('PROJ-X', 'Project X', ccX)
  projF = await mkProject('PROJ-F', 'Project F', ccF)

  await t.client`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
  const [{ id: auditId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
  await t.client`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${projId}::uuid, 20.00, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`

  const mkInstance = async (teammateId: string, cou: string) => {
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${regionId}::uuid, ${cou}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
    return r!.id
  }
  const instId = await mkInstance(ownerId, ccId)
  const philInst = await mkInstance(philId, ccX)

  const ar = async (
    cost: number,
    tsIso: string,
    key: string,
    opts: { inst?: string; tm?: string; cou?: string | null; project?: string | null } = {},
  ) => {
    const inst = opts.inst ?? instId
    const tm = opts.tm ?? ownerId
    const cou = opts.cou === undefined ? ccId : opts.cou
    const project = opts.project === undefined ? projId : opts.project
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${regionId}::uuid, ${ccId}::uuid, ${cou}::uuid, ${project}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100, ${cost}, 'tier-1', 'estimated', ${tsIso}::timestamptz, ${key})`
  }
  await ar(30, monthStartIso, 'conv-mtd')
  await ar(70, prevMonthDayIso, 'conv-prev')
  await ar(5, futureThisMonthIso, 'conv-future')

  await ar(11, monthStartIso, 'x-arm1', { inst: philInst, tm: philId, cou: ccX, project: projX })
  await ar(17, monthStartIso, 'x-untagged', { inst: philInst, tm: philId, cou: ccX, project: null })
  await ar(19, monthStartIso, 'x-foreign', { inst: philInst, tm: philId, cou: ccX, project: projF })
  await ar(29, monthStartIso, 'x-cross', { inst: philInst, tm: philId, cou: ccF, project: projX })
  await ar(31, monthStartIso, 'x-member', { inst: philInst, tm: philId, cou: null, project: null })
  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, project_id)
    VALUES (${philId}::uuid, ${regionId}::uuid, ${ccX}::uuid, ${monthStartIso}::date, 'claude-code', 23, 0, 'api-reconciled', ${projX}::uuid)`
  await t.client`INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${philId}::uuid, ${monthStartIso}::date, 'claude-ai', 100, 100, 13, 'anthropic-analytics-api', false,
       ${regionId}::uuid, ${ccX}::uuid, ${ccX}::uuid, 'ingest-snapshot')`

  for (let i = 1; i <= 26; i++) {
    const code = `PROJ-Z${String(i).padStart(2, '0')}`
    const id = await mkProject(code, `Z Project ${i}`, ccZ)
    await ar(i, monthStartIso, `z-${i}`, { cou: ccZ, project: id })
  }
  await mkProject('PROJ-ZDEAD', 'Z Finished', ccZ, '2020-06-01T00:00:00.000Z')
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('/me/cost-centres — the owner payload a browser can now ask for', () => {
  it('serves the owner their centres, their projects, and the burn reconciliation', async () => {
    const r = await call()
    expect(r.total).toBe(3)
    expect(r.cost_centres.map((c) => c.code)).toEqual(['w', 'x', 'z'])
    expect(cc(r, 'w').projects.map((p) => p.code)).toEqual(['PROJ-W'])
    expect(cc(r, 'w').mtd_cost_usd).toBe('30.00')
    expect(Number(cc(r, 'w').reconciliation.burn_usd)).toBe(30)
  })

  it('a non-owner gets an empty list, not a 403 — ownership is a relationship', async () => {
    const stranger = { ...ownerSession(), teammateId: '11111111-1111-4111-8111-111111111111' } as Session
    const r = (await handler(ev(stranger))) as unknown as Resp
    expect(r.cost_centres).toEqual([])
    expect(r.total).toBe(0)
  })
})

describe('/me/cost-centres — the reconciliation closes over all three arms', () => {
  it('publishes every term, each at its own amount', async () => {
    const x = cc(await call(), 'x')
    const r = x.reconciliation
    expect(Number(r.burn_usd)).toBe(11 + 13 + 17 + 19)
    expect(Number(r.ingest_only_usd)).toBe(13)
    expect(Number(r.untagged_usd)).toBe(17)
    expect(Number(r.foreign_project_usd)).toBe(19)
    expect(Number(r.off_centre_usd)).toBe(23 + 29)
    expect(Number(r.member_untagged_usd)).toBe(31)
  })

  it('Σ projects is the PROJECT clamp — arm 2 and a cross-centre emit are in it', async () => {
    const x = cc(await call(), 'x')
    expect(x.mtd_cost_usd).toBe('63.00')
    expect(x.projects.find((p) => p.code === 'PROJ-X')!.mtd_cost_usd).toBe('63.00')
    expect(x.projects.map((p) => p.code)).toEqual(['PROJ-X'])
  })

  it('the identity actually CLOSES — Σ projects + terms = the centre’s own burn', async () => {
    const x = cc(await call(), 'x')
    const r = x.reconciliation
    const lhs =
      Number(x.mtd_cost_usd) +
      Number(r.ingest_only_usd) +
      Number(r.untagged_usd) +
      Number(r.foreign_project_usd) -
      Number(r.off_centre_usd)
    expect(lhs).toBeCloseTo(Number(r.burn_usd), 6)
    expect(63 + 13 + 17 + 19 - 52).toBe(60)
    expect(lhs + Number(r.member_untagged_usd)).not.toBeCloseTo(Number(r.burn_usd), 6)
  })
})

describe('/me/cost-centres — the window is a param, and never open-ended', () => {
  it('with NO params: month to date — a row dated LATER THIS MONTH is excluded', async () => {
    const p = proj(await call())
    expect(p.mtd_cost_usd).toBe('30.00')
    const [{ total }] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
      WHERE project_id = ${projId}::uuid
        AND ts_event >= ${monthStartIso}::timestamptz
        AND ts_event <  ${nextMonthStartIso}::timestamptz`
    expect(Number(total)).toBe(35)
  })

  it('the current month asked for BY NAME is the same month-to-date figure', async () => {
    expect(proj(await call(`month=${currentMonth}`)).mtd_cost_usd).toBe('30.00')
  })

  it('a PAST month reports that month’s own spend, not month-to-date', async () => {
    const p = proj(await call(`month=${prevMonth}`))
    expect(p.mtd_cost_usd).toBe('70.00')
    expect(p.utilisation).toBe(3.5)
  })

  it('a custom range windows the burn while the ALLOCATION stays current-effective', async () => {
    const p = proj(await call(`from=${prevMonth}-01&to=${prevMonth}-28`))
    expect(p.mtd_cost_usd).toBe('70.00')
    expect(p.allocation_usd).toBe('20.00')
  })

  it('a range reaching into the future is CLAMPED at now, not left open', async () => {
    const p = proj(await call(`from=${monthStartDate}&to=${futureToDate}`))
    expect(p.mtd_cost_usd).toBe('30.00')
  })

  it('the nav count probe still answers without the P&L aggregation', async () => {
    const r = await call('count=1')
    expect(r.cost_centres).toEqual([])
    expect(r.total).toBe(3)
  })

  it('a malformed period is THIS project’s problem document, naming the field', async () => {
    await expect(call('month=nope')).rejects.toMatchObject({
      statusCode: 400,
      data: {
        type: 'https://tokenscope.example.com/errors/validation',
        status: 400,
        detail: expect.stringContaining('month'),
      },
    })
  })
})

describe('/me/cost-centres — the EFFECTIVE window is published, not the requested one', () => {
  it('a clamped range reports the day it actually stops at', async () => {
    const r = await call(`from=${monthStartDate}&to=${futureToDate}`)
    expect(r.window.from).toBe(monthStartDate)
    expect(r.window.to).toBe(todayDate)
    expect(r.window.to).not.toBe(futureToDate)
    expect(r.window.runs_to_now).toBe(true)
  })

  it('a completed month names itself, and its `to` is the month’s LAST day', async () => {
    const r = await call(`month=${prevMonth}`)
    expect(r.window.month).toBe(prevMonth)
    expect(r.window.from).toBe(`${prevMonth}-01`)
    expect(r.window.to.slice(0, 7)).toBe(prevMonth)
    expect(r.window.to).toBe(new Date(Date.parse(monthStartIso) - 1).toISOString().slice(0, 10))
    expect(r.window.runs_to_now).toBe(false)
  })

  it('month-to-date is NOT a whole calendar month, and does not claim to be', async () => {
    const r = await call()
    expect(r.window.month).toBeNull()
    expect(r.window.from).toBe(monthStartDate)
    expect(r.window.runs_to_now).toBe(true)
  })
})

describe('/me/cost-centres — a forward-looking figure needs the window that licenses it', () => {
  it('a past month carries NO exhaustion projection — it cannot run out in the future', async () => {
    expect(proj(await call()).projected_exhaustion_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(proj(await call(`month=${prevMonth}`)).mtd_cost_usd).toBe('70.00')
    expect(proj(await call(`month=${prevMonth}`)).projected_exhaustion_date).toBeNull()
  })

  it('a range that IS this month-to-date still projects — the arithmetic fits it', async () => {
    const live = proj(await call(`from=${monthStartDate}&to=${futureToDate}`))
    expect(live.projected_exhaustion_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('a LONGER range running to now does NOT project — the divisor would be wrong', async () => {
    const p = proj(await call(`from=${prevMonth}-01&to=${futureToDate}`))
    expect(Number(p.mtd_cost_usd)).toBe(100)
    expect(p.projected_exhaustion_date).toBeNull()
  })

  it('velocity is a LIVE rate: present while the window runs to now, absent when it does not', async () => {
    expect(proj(await call()).velocity).not.toBeNull()
    expect(proj(await call(`from=${monthStartDate}&to=${futureToDate}`)).velocity).not.toBeNull()
    expect(proj(await call(`month=${prevMonth}`)).velocity).toBeNull()
    expect(proj(await call(`from=${prevMonth}-01&to=${prevMonth}-28`)).velocity).toBeNull()
  })
})

describe('/me/cost-centres — the project list is ranked, bounded, and honest about it', () => {
  it('returns the top page by BURN, capped, with the rest named', async () => {
    const z = cc(await call(), 'z')
    expect(z.projects.length).toBe(OWNER_PROJECT_ROW_CAP)
    expect(z.projects[0]!.mtd_cost_usd).toBe('26.00')
    expect(z.projects.at(-1)!.mtd_cost_usd).toBe('2.00')
    expect(z.project_count).toBe(27)
    expect(z.omitted_projects.count).toBe(2)
    expect(z.omitted_projects.cost_usd).toBe('1.00')
    expect(z.omitted_projects.dormant_count).toBe(1)
    expect(z.projects.some((p) => p.code === 'PROJ-ZDEAD')).toBe(false)
  })

  it('the roll-up still counts what the page does not show', async () => {
    const z = cc(await call(), 'z')
    const shown = z.projects.reduce((s, p) => s + Number(p.mtd_cost_usd), 0)
    expect(Number(z.mtd_cost_usd)).toBe(351)
    expect(shown + Number(z.omitted_projects.cost_usd)).toBeCloseTo(Number(z.mtd_cost_usd), 6)
    expect(Number(z.reconciliation.burn_usd)).toBe(351)
  })

  it('a centre with nothing held back says so with zeroes, not with silence', async () => {
    const w = cc(await call(), 'w')
    expect(w.omitted_projects).toEqual({ count: 0, cost_usd: '0.00', dormant_count: 0 })
  })
})

describe('/me/cost-centres — the rollup read is the live read, to the cent', () => {
  let qOwner = ''
  let qUnit = ''
  const dayAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10)

  const session = (): Session => ({ ...ownerSession(), teammateId: qOwner }) as Session
  const callQ = async (query: string): Promise<Resp> => (await handler(ev(session(), query))) as unknown as Resp

  beforeAll(async () => {
    const mkUnit = async (path: string, code: string) => {
      await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${regionId}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', true)`
      const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
      return r!.id
    }
    qUnit = await mkUnit('q', 'q')
    const otherUnit = await mkUnit('qo', 'qo')
    const mkTeammate = async (email: string, unit: string) => {
      await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
        VALUES ('oid-'||${email}, ${email}, ${email}, ${regionId}::uuid, ${unit}::uuid, true)`
      const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
      return r!.id
    }
    qOwner = await mkTeammate('q-owner@a.test', qUnit)
    const member = await mkTeammate('q-member@a.test', qUnit)
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${qUnit}::uuid, ${qOwner}::uuid)`
    const mkProject = async (code: string, cou: string) => {
      await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
        VALUES (${code}, 'hash-'||${code}, ${code}, 'billable', ${regionId}::uuid, ${cou}::uuid)`
      const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
      return r!.id
    }
    const projQ = await mkProject('PROJ-Q', qUnit)
    const projOther = await mkProject('PROJ-QO', otherUnit)
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${member}::uuid, 'claude-code', ${regionId}::uuid, ${qUnit}::uuid, 'h', 'P')`
    const [{ id: inst }] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${member}::uuid LIMIT 1`

    const ar = async (cost: number, tsIso: string, key: string, cou: string | null, project: string | null) => {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${inst}::uuid, ${member}::uuid, ${regionId}::uuid, ${qUnit}::uuid, ${cou}::uuid, ${project}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100, ${cost}, 'tier-1', 'estimated', ${tsIso}::timestamptz, ${key})`
    }
    // why(invariant): the days lie past the 62-day horizon, in last month, recent and today (read live), each carrying every kind of row the cards and their reconciliation add up.
    const days = [
      [dayAgo(100), 1],
      [`${prevMonth}-05`, 2],
      [dayAgo(3), 3],
      [todayDate, 4],
    ] as const
    for (const [d, k] of days) {
      const ts = `${d}T00:00:00.000Z`
      await ar(10 * k, ts, `q-tagged-${d}`, qUnit, projQ)
      await ar(7 * k, ts, `q-untagged-${d}`, qUnit, null)
      await ar(5 * k, ts, `q-foreign-${d}`, qUnit, projOther)
      await ar(3 * k, ts, `q-cross-${d}`, otherUnit, projQ)
      await ar(2 * k, ts, `q-member-${d}`, null, null)
    }
    await buildUsageRollup(t.db)
  }, 180_000)

  const figures = (r: Resp) => ({
    cost_centres: r.cost_centres,
    total: r.total,
    window: r.window,
  })
  const windows = [
    ['a month', `month=${prevMonth}`],
    ['a window from over 62 days ago to now', `from=${dayAgo(100)}&to=${todayDate}`],
    ['a recent window to now', `from=${dayAgo(10)}&to=${todayDate}`],
  ] as const

  for (const [label, query] of windows) {
    it(`${label}: the cards are the same from the rollup as from the live lane`, async () => {
      const withRollup = await callQ(query)
      expect(withRollup.totals_freshness, 'the rollup must have served this window').toBeTruthy()
      expect(withRollup.cost_centres[0]!.projects.length).toBe(1)

      const [saved] = await t.client<{ value: string }[]>`
        SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
      try {
        const live = await callQ(query)
        expect(live.totals_freshness ?? null).toBeNull()
        expect(figures(withRollup)).toEqual(figures(live))
      } finally {
        await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', ${saved!.value})`
      }
    })
  }

  it('the "as of" line also waits for a rebuild of someone placed in the unit who is on no project', async () => {
    const query = `month=${prevMonth}`
    const [run] = await t.client<{ id: string }[]>`
      INSERT INTO worker_run (worker_name, status, started_at, finished_at)
      VALUES ('usage-rollup', 'success', now(), now()) RETURNING id::text AS id`
    try {
      expect((await callQ(query)).totals_freshness?.state).toBe('current')
      await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason)
        VALUES ('q-owner-unit', ${[qOwner]}::uuid[], ${`${prevMonth}-05`}::date, ${`${prevMonth}-05`}::date, 'test')`
      expect((await callQ(query)).totals_freshness?.state).toBe('updating')
    } finally {
      await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'q-owner-unit'`
      await t.client`DELETE FROM worker_run WHERE id = ${run!.id}::uuid`
    }
  })

  it('the long window adds up what was written, with today read live', async () => {
    const r = await callQ(`from=${dayAgo(100)}&to=${todayDate}`)
    const q = r.cost_centres[0]!
    const k = 1 + 2 + 3 + 4
    expect(q.projects[0]!.mtd_cost_usd).toBe(((10 + 3) * k).toFixed(2))
    expect(Number(q.reconciliation.untagged_usd)).toBe(7 * k)
    expect(Number(q.reconciliation.member_untagged_usd)).toBe(2 * k)
    expect(Number(q.reconciliation.off_centre_usd)).toBe(3 * k)
    expect(Number(q.reconciliation.foreign_project_usd)).toBe(5 * k)
  })
})
