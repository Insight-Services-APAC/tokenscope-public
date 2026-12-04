// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import { buildUsageRollup } from '../helpers/usage-rollup'
import type { Session } from '../../../server/utils/auth'
import type { OverSoftCap } from '#shared/reports/types'
import drillHandler from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import exportHandler from '../../../server/api/v1/reports/export.get'
import { costCentreRosterScope } from '../../../server/reporting/cost-centres'
import { fetchOverSoftCap } from '../../../server/reporting/engine/over-soft-cap'
import { resolveReportWindow } from '../../../server/reporting/params'

let t: TestDb
let region = ''
let ccMain = ''
let ccOther = ''
let unitChild = ''

const ev = (session: Session, query = '', params: Record<string, string> = {}) => {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof drillHandler>[0]
}
const gfo = (): Session =>
  ({ teammateId: '00000000-0000-0000-0000-000000000009', email: 'x@x.test', displayName: 'X', role: 'platform-admin', regionId: region, orgPath: 'osc', issuedAt: new Date().toISOString() } as unknown as Session)

const cents = (n: number) => Math.round(n * 100)

interface DrillResp {
  burnUsd: number
  overSoftCap: OverSoftCap
}

const drill = async (ccId: string, query = 'month=2026-03'): Promise<DrillResp> =>
  (await drillHandler(ev(gfo(), query, { ccId }))) as unknown as DrillResp

const osc = async (ccId: string, query = 'month=2026-03'): Promise<OverSoftCap> =>
  (await drill(ccId, query)).overSoftCap

const byName = (d: OverSoftCap, name: string) => d.over.find((r) => r.teammate === name)

const MAIN = {
  rosterCount: 6,
  rosterUsd: 2915,
  allocatedUsd: 1820,
  unallocatedUsd: 1095,
  overCount: 4,
  overUsd: 1050,
  withinTeammates: 2,
  withinUnallocatedUsd: 45,
  fullyAllocated: 1,
  burnUsd: 3820,
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_BASE_ALLOWANCE_USD = '100'

  await t.client`INSERT INTO region (code, display_name) VALUES ('osc', 'Soft Cap Region')`
  const [rg] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='osc'`
  region = rg!.id

  const mkUnit = async (path: string, code: string, costOwning: boolean, parentId: string | null = null) => {
    await t.client`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${parentId}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', ${costOwning})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND code=${code}`
    return r!.id
  }
  const root = await mkUnit('osc', 'default', false)
  ccMain = await mkUnit('osc.main', 'main', true, root)
  ccOther = await mkUnit('osc.other', 'other', true, root)
  unitChild = await mkUnit('osc.main.team', 'mainteam', false, ccMain)

  for (const [id, email] of [
    ['00000000-0000-0000-0000-000000000009', 'gfo@osc.test'],
    ['00000000-0000-0000-0000-00000000000c', 'outsider@osc.test'],
  ] as const) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${id}::uuid, 'oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${root}::uuid, true)`
  }
  // why(rbac): grants are keyed on teammate id, not role; no other persona in this file uses this id, so the grant widens nothing else.
  await grantReportAccess(t.client, '00000000-0000-0000-0000-000000000009')

  const mkTeammate = async (unit: string, name: string, active = true) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${name}, ${name}||'@osc.test', ${name}, ${region}::uuid, ${unit}::uuid, ${active})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${name + '@osc.test'}`
    return r!.id
  }
  const vee = await mkTeammate(ccMain, 'Vee')
  const mo = await mkTeammate(ccMain, 'Mo')
  const ren = await mkTeammate(unitChild, 'Ren')
  const ida = await mkTeammate(ccMain, 'Ida')
  const cy = await mkTeammate(ccMain, 'Cy')
  const nia = await mkTeammate(ccMain, 'Nia')
  const gus = await mkTeammate(ccMain, 'Gus', false)
  const zed = await mkTeammate(ccOther, 'Zed')

  const instances = new Map<string, string>()
  const mkInstance = async (teammate: string, unit: string) => {
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p-'||${teammate}, ${teammate}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammate}::uuid LIMIT 1`
    instances.set(teammate, r!.id)
  }
  for (const [tm, unit] of [
    [vee, ccMain], [mo, ccMain], [ren, unitChild], [ida, ccMain],
    [cy, ccMain], [nia, ccMain], [gus, ccMain], [zed, ccOther],
  ] as const) {
    await mkInstance(tm, unit)
  }

  const mkProject = async (code: string, cou: string, endDate: string | null = null) => {
    await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
      VALUES (${code}, 'h-'||${code}, ${code}, 'billable', ${region}::uuid, ${cou}::uuid, ${endDate}::timestamptz)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
    return r!.id
  }
  const pLive1 = await mkProject('OSC-LIVE-1', ccMain)
  const pLive2 = await mkProject('OSC-LIVE-2', ccMain)
  await mkProject('OSC-OTHER', ccOther)
  const pEnded = await mkProject('OSC-ENDED', ccMain, '2026-04-15')

  const assign = async (project: string, teammate: string, lo = '2020-01-01', hi: string | null = null) => {
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective)
      VALUES (${project}::uuid, ${teammate}::uuid, tstzrange(${lo}::timestamptz, ${hi}::timestamptz, '[)'))`
  }
  await assign(pLive1, vee)
  await assign(pLive2, vee)
  await assign(pLive1, mo)
  await assign(pLive1, cy)
  await assign(pLive1, nia)
  await assign(pEnded, ren)
  await assign(pLive2, ren, '2020-01-01', '2021-01-01')

  const ar = async (
    teammate: string, unit: string, day: string, cost: number,
    projectId: string | null, cou: string | null, tool = 'claude-code',
  ) => {
    const inst = instances.get(teammate)!
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${teammate}::uuid, ${region}::uuid, ${unit}::uuid, ${cou}::uuid, ${projectId}::uuid,
              ${tool}, 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated',
              (${day}::date)::timestamp, 'conv-'||${teammate}||'-'||${day}||'-'||${cost}::text)`
  }
  await ar(vee, ccMain, '2026-03-02', 1600, pLive1, ccMain)
  await ar(vee, ccMain, '2026-03-03', 200, null, null)
  await ar(ren, unitChild, '2026-03-04', 300, null, null)
  await ar(ida, ccMain, '2026-03-05', 100, null, null)
  await ar(cy, ccMain, '2026-03-06', 220, pLive1, ccMain)
  await ar(nia, ccMain, '2026-03-07', 45, null, null)
  await ar(gus, ccMain, '2026-03-08', 2000, pLive1, ccMain)
  await ar(gus, ccMain, '2026-03-09', 900, null, null)
  await ar(zed, ccOther, '2026-03-10', 700, null, null)
  await ar(vee, ccMain, '2026-02-28', 5000, null, null)
  await ar(vee, ccMain, '2026-04-01', 6000, null, null)

  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, project_id, day, tool, cost_usd, tokens, source)
    VALUES (${mo}::uuid, ${region}::uuid, ${ccMain}::uuid, NULL, '2026-03-11'::date, 'copilot-cli', 450, 0, 'api-reconciled')`
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('the population is the ROSTER, not the burn', () => {
  it('rosterCount is the cost centre PLACEMENT count, read back from the placements themselves', async () => {
    const [placed] = [
      ...(await t.client<{ n: string }[]>`
        SELECT COUNT(*)::text AS n FROM teammate
         WHERE is_active = TRUE
           AND org_unit_id IN (SELECT id FROM org_unit WHERE path <@ 'osc.main'::ltree AND region_id = ${region}::uuid)`),
    ]
    const d = await osc(ccMain)
    expect(d.rosterCount).toBe(Number(placed!.n))
    expect(d.rosterCount).toBe(MAIN.rosterCount)
  })

  it('a teammate whose ONLY usage is NULL-CoU Copilot reconciliation is on the card — and leads it', async () => {
    const d = await osc(ccMain)
    const mo = byName(d, 'Mo')
    expect(mo).toBeDefined()
    expect(cents(mo!.unallocatedUsd)).toBe(cents(450))
    expect(d.over[0]!.teammate).toBe('Mo')

    const r = await drill(ccMain)
    expect(cents(r.burnUsd)).toBe(cents(MAIN.burnUsd))
    expect(cents(r.burnUsd)).not.toBe(cents(MAIN.burnUsd + 450))
  })

  it('the roster denominator is NOT the burn, and NEITHER contains the other', async () => {
    const r = await drill(ccMain)
    expect(cents(r.overSoftCap.rosterUsd)).toBe(cents(MAIN.rosterUsd))
    expect(cents(r.burnUsd)).toBe(cents(MAIN.burnUsd))
    expect(cents(r.overSoftCap.rosterUsd)).not.toBe(cents(r.burnUsd))
    expect(r.burnUsd).toBeGreaterThan(r.overSoftCap.rosterUsd)
    expect(cents(r.overSoftCap.unallocatedUsd)).toBe(cents(MAIN.unallocatedUsd))
  })

  it('someone placed on a NON-cost-owning node BELOW the centre is on its roster', async () => {
    const d = await osc(ccMain)
    expect(byName(d, 'Ren')).toBeDefined()
    expect(cents(byName(d, 'Ren')!.unallocatedUsd)).toBe(cents(300))
  })

  it('a DEACTIVATED leaver is not on the roster, in the count OR in the money', async () => {
    const d = await osc(ccMain)
    expect(byName(d, 'Gus')).toBeUndefined()
    expect(d.rosterCount).toBe(MAIN.rosterCount)
    expect(d.rosterCount).not.toBe(MAIN.rosterCount + 1)
    expect(cents(d.rosterUsd)).toBe(cents(MAIN.rosterUsd))
    expect(cents(d.rosterUsd)).not.toBe(cents(MAIN.rosterUsd + 2900))
    expect(cents(d.unallocatedUsd)).not.toBe(cents(MAIN.unallocatedUsd + 900))
  })

  it('a cost centre that does not resolve clamps to NO ONE, never to the whole company', async () => {
    const win = resolveReportWindow({ month: '2026-03' }, { now: new Date() })
    const ghost = await costCentreRosterScope(t.db, '00000000-0000-0000-0000-0000000000ff')
    const empty = await fetchOverSoftCap(t.db, ghost, win)
    expect(empty.rosterCount).toBe(0)
    expect(empty.over).toEqual([])
    expect(cents(empty.rosterUsd)).toBe(0)

    const everyone = await fetchOverSoftCap(t.db, { kind: 'whole-company', lane: 'usage' }, win)
    expect(everyone.rosterCount).toBeGreaterThan(0)
    expect(empty.rosterCount).not.toBe(everyone.rosterCount)
  })

  it('the clamp is THREADED — a sibling cost centre answers with its own roster', async () => {
    const d = await osc(ccOther)
    expect(d.rosterCount).toBe(1)
    expect(cents(d.rosterUsd)).toBe(cents(700))
    expect(d.over.map((r) => r.teammate)).toEqual(['Zed'])
    expect(d.rosterCount).not.toBe(MAIN.rosterCount)
    expect(d.over[0]!.group).toBe('on-no-project')
    expect(d.over[0]!.projects).toBe(0)
  })

  it('spend either side of the window is outside the denominator', async () => {
    const d = await osc(ccMain)
    expect(cents(d.rosterUsd)).toBe(cents(MAIN.rosterUsd))
    expect(cents(d.rosterUsd)).not.toBe(cents(MAIN.rosterUsd + 5000))
    expect(cents(d.rosterUsd)).not.toBe(cents(MAIN.rosterUsd + 6000))
  })
})

describe('the two identities', () => {
  it('THE PARTITION: the groups are mutually exclusive AND exhaustive over the roster', async () => {
    for (const cc of [ccMain, ccOther]) {
      const d = await osc(cc)
      expect(d.over.length + d.withinAllowance.teammates).toBe(d.rosterCount)
      expect(d.overCount + d.withinAllowance.teammates).toBe(d.rosterCount)
      expect(d.groups['on-projects'].total + d.groups['on-no-project'].total).toBe(d.overCount)
      expect(cents(d.groups['on-projects'].totalUsd + d.groups['on-no-project'].totalUsd)).toBe(cents(d.overUsd))
      expect(d.maxUnallocatedUsd).toBe(Math.max(0, ...d.over.map((r) => r.unallocatedUsd)))
      const ids = d.over.map((r) => r.teammateId)
      expect(new Set(ids).size).toBe(ids.length)
      for (const r of d.over) expect(['on-projects', 'on-no-project']).toContain(r.group)
    }
  })

  it('THE FOOTING: allocated + unallocated = rosterUsd, cent-exact, in the same lane', async () => {
    for (const cc of [ccMain, ccOther]) {
      const d = await osc(cc)
      expect(cents(d.allocatedUsd + d.unallocatedUsd)).toBe(cents(d.rosterUsd))
    }
    const d = await osc(ccMain)
    expect(cents(d.allocatedUsd)).toBe(cents(MAIN.allocatedUsd))
    expect(cents(d.unallocatedUsd)).toBe(cents(MAIN.unallocatedUsd))
  })

  it('the over-cap rows and the within-allowance line together account for every unallocated dollar', async () => {
    const d = await osc(ccMain)
    const overUsd = d.over.reduce((a, r) => a + r.unallocatedUsd, 0)
    expect(cents(overUsd + d.withinAllowance.unallocatedUsd)).toBe(cents(d.unallocatedUsd))
    expect(cents(overUsd)).toBe(cents(MAIN.overUsd))
    expect(cents(d.overUsd)).toBe(cents(MAIN.overUsd))
    expect(d.overCount).toBe(MAIN.overCount)
    expect(d.withinAllowance.teammates).toBe(MAIN.withinTeammates)
    expect(cents(d.withinAllowance.unallocatedUsd)).toBe(cents(MAIN.withinUnallocatedUsd))
  })

  it('FULLY ALLOCATED means spent-and-all-on-a-budget, never "spent nothing"', async () => {
    const d = await osc(ccMain)
    expect(d.withinAllowance.fullyAllocated).toBe(MAIN.fullyAllocated)
  })
})

describe('which conversation the reader is handed', () => {
  it('over the cap WITH an active membership reads as a nudge', async () => {
    const d = await osc(ccMain)
    expect(byName(d, 'Vee')!.group).toBe('on-projects')
    expect(byName(d, 'Vee')!.projects).toBe(2)
    expect(byName(d, 'Mo')!.group).toBe('on-projects')
  })

  it('an ENDED project is NOT a budget to nudge toward — the same gate the write path applies', async () => {
    const d = await osc(ccMain)
    const ren = byName(d, 'Ren')!
    expect(ren.group).toBe('on-no-project')
    expect(ren.projects).toBe(0)
  })

  it('no active membership at all reads as an allocation, not a nudge', async () => {
    const d = await osc(ccMain)
    expect(byName(d, 'Ida')!.group).toBe('on-no-project')
    expect(byName(d, 'Ida')!.projects).toBe(0)
  })
})

describe('the cap is the gate, and it is the product’s own policy', () => {
  it('THE RATE IS NOT A GATE: 88% tagged and still 2× the cap is on the list', async () => {
    const d = await osc(ccMain)
    const vee = byName(d, 'Vee')!
    expect(cents(vee.unallocatedUsd)).toBe(cents(200))
    expect(vee.capMultiple).toBeCloseTo(2, 6)
    expect(vee.taggedRate).toBeCloseTo(1600 / 1800, 6)
    expect(vee.taggedRate).toBeGreaterThan(0.6)
  })

  it('EXACTLY at the cap is over it — the same `>=` the developer’s own page badges', async () => {
    const d = await osc(ccMain)
    expect(d.softCapUsd).toBe(100)
    const ida = byName(d, 'Ida')!
    expect(cents(ida.unallocatedUsd)).toBe(cents(100))
    expect(ida.capMultiple).toBeCloseTo(1, 6)
  })

  it('under the cap is NOT on the list, however untidy the tagging', async () => {
    const d = await osc(ccMain)
    expect(byName(d, 'Nia')).toBeUndefined()
    expect(byName(d, 'Cy')).toBeUndefined()
  })

  it('the cap follows NUXT_BASE_ALLOWANCE_USD — one global setting, read per request', async () => {
    const prev = process.env.NUXT_BASE_ALLOWANCE_USD
    try {
      process.env.NUXT_BASE_ALLOWANCE_USD = '400'
      const d = await osc(ccMain)
      expect(d.softCapUsd).toBe(400)
      expect(d.over.map((r) => r.teammate)).toEqual(['Mo'])
      expect(d.over.length + d.withinAllowance.teammates).toBe(d.rosterCount)
      expect(cents(d.rosterUsd)).toBe(cents(MAIN.rosterUsd))
    } finally {
      process.env.NUXT_BASE_ALLOWANCE_USD = prev
    }
  })

  it('a $0 cap states no multiple, and never lists a $0 row', async () => {
    const prev = process.env.NUXT_BASE_ALLOWANCE_USD
    try {
      process.env.NUXT_BASE_ALLOWANCE_USD = '0'
      const d = await osc(ccMain)
      expect(d.softCapUsd).toBe(0)
      expect(byName(d, 'Cy')).toBeUndefined()
      expect(d.over.map((r) => r.teammate).sort()).toEqual(['Ida', 'Mo', 'Nia', 'Ren', 'Vee'])
      for (const r of d.over) {
        expect(r.capMultiple).toBeNull()
        expect(r.unallocatedUsd).toBeGreaterThan(0)
      }
      expect(d.over.length + d.withinAllowance.teammates).toBe(d.rosterCount)
    } finally {
      process.env.NUXT_BASE_ALLOWANCE_USD = prev
    }
  })
})

describe('the empty case, and the export', () => {
  it('a window with no consumption reports an EMPTY over-list over a REAL roster', async () => {
    const d = await osc(ccMain, 'month=2026-05')
    expect(d.over).toEqual([])
    expect(d.rosterCount).toBe(MAIN.rosterCount)
    expect(d.withinAllowance.teammates).toBe(MAIN.rosterCount)
    expect(cents(d.rosterUsd)).toBe(0)
    expect(d.withinAllowance.fullyAllocated).toBe(0)
  })

  it('the CSV carries the six agreed columns, byte-identical to the card', async () => {
    const csv = (await exportHandler(
      ev(gfo(), `scope=cost-centre&report=over-soft-cap&cc=${ccMain}&month=2026-03`),
    )) as unknown as string
    const lines = csv.trim().split('\n')

    expect(lines[1]).toBe('teammate,unallocated_usd,cap_multiple,tagged_rate_pct,projects,group')
    expect(lines.length).toBe(2 + MAIN.overCount)

    const d = await osc(ccMain)
    expect(lines[2]).toBe('Mo,450.00,4.5,0.0,1,on-projects')
    expect(lines[0]).toContain(`soft_cap_usd=${d.softCapUsd.toFixed(2)}`)
    expect(lines[0]).toContain(`roster=${d.rosterCount}`)
    expect(lines[0]).toContain(`roster_usd=${d.rosterUsd.toFixed(2)}`)
    expect(lines[0]).toContain(`within_allowance=${d.withinAllowance.teammates}`)

    expect(lines.slice(2)).toEqual(
      d.over.map((r) =>
        [
          r.teammate,
          r.unallocatedUsd.toFixed(2),
          r.capMultiple != null ? r.capMultiple.toFixed(1) : 'n/a',
          (r.taggedRate * 100).toFixed(1),
          String(r.projects),
          r.group,
        ].join(','),
      ),
    )
  })

  it('the export is gated by the SAME cost-centre resolution as the drill (anti-IDOR)', async () => {
    const outsider: Session = {
      ...gfo(),
      role: 'manager',
      orgPath: 'osc.other',
      teammateId: '00000000-0000-0000-0000-00000000000c',
    } as Session
    await expect(
      exportHandler(ev(outsider, `scope=cost-centre&report=over-soft-cap&cc=${ccMain}&month=2026-03`)),
    ).rejects.toMatchObject({ statusCode: 403 })
    const ok = (await exportHandler(
      ev(outsider, `scope=cost-centre&report=over-soft-cap&cc=${ccOther}&month=2026-03`),
    )) as unknown as string
    expect(ok).toContain('Zed')
  })
})

describe('the drill contract: this card carries its own admission facts', () => {
  const win = () => resolveReportWindow({ month: '2026-03' }, { now: new Date() })

  it('every confirmed roster row states BOTH facts — never absent, never inferred', async () => {
    const d = await fetchOverSoftCap(t.db, await costCentreRosterScope(t.db, ccMain), win())
    expect(d.over.length).toBe(MAIN.overCount)
    for (const r of d.over) {
      expect(typeof r.isActive, `isActive on ${r.teammate}`).toBe('boolean')
      expect(typeof r.isProvisional, `isProvisional on ${r.teammate}`).toBe('boolean')
      expect(r.isActive).toBe(true)
      expect(r.isProvisional).toBe(false)
    }
  })

  it('a PROVISIONAL shadow on the roster is listed, and says so', async () => {
    await t.client`UPDATE teammate SET provisional = true WHERE email = 'Ida@osc.test'`
    try {
      const d = await fetchOverSoftCap(t.db, await costCentreRosterScope(t.db, ccMain), win())
      expect(d.rosterCount).toBe(MAIN.rosterCount)
      expect(cents(d.rosterUsd)).toBe(cents(MAIN.rosterUsd))
      expect(d.over.length).toBe(MAIN.overCount)

      const ida = byName(d, 'Ida')!
      expect(ida).toBeTruthy()
      expect(ida.isProvisional).toBe(true)
      expect(ida.isActive).toBe(true)
      expect(byName(d, 'Vee')!.isProvisional).toBe(false)
      expect(byName(d, 'Mo')!.isProvisional).toBe(false)
    } finally {
      await t.client`UPDATE teammate SET provisional = false WHERE email = 'Ida@osc.test'`
    }
  })
})
