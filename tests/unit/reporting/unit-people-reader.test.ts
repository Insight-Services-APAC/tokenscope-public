// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { fetchUnitPeopleUsage } from '../../../server/reporting/unit-people'

const FIN = '9a1e0000-0000-4000-8000-000000000001'
const OPS = '9a1e0000-0000-4000-8000-000000000002'
const ME = '9a1e0000-0000-4000-8000-0000000000aa'
const REGION = '9a1e0000-0000-4000-8000-0000000000bb'
const WINDOW = { startIso: '2026-10-01T00:00:00.000Z', endIso: '2026-11-01T00:00:00.000Z' }

const platform = { teammateId: ME, role: 'platform-admin', regionId: REGION, orgPath: 'default' } as never
const developer = { teammateId: ME, role: 'developer', regionId: REGION, orgPath: 'default.ops' } as never
const regionAdmin = { teammateId: ME, role: 'admin', regionId: REGION, orgPath: 'default' } as never

const recordingDb = (rows: unknown[] = []) => {
  const queries: SQL[] = []
  return {
    queries,
    db: {
      execute: async (q: SQL) => {
        queries.push(q)
        return rows
      },
    } as never,
  }
}
const render = (q: SQL) => {
  const { sql: text, params } = new PgDialect().sqlToQuery(q)
  const flat = text.replace(/\s+/g, ' ').replace(/\(SELECT \* FROM (usage_rollup_daily|usage_unit_daily|v_resolved_usage|v_resolved_usage_current|v_complete_usage) WHERE tool <> 'm365-copilot' OR \(SELECT public\.m365_usage_visible\(\)\)\)/g, '$1')
  return { flat, text, params }
}
const statementFor = async (caller: never, ids: string[] = [FIN, OPS]) => {
  const { db, queries } = recordingDb()
  await fetchUnitPeopleUsage(db, caller, ids, WINDOW)
  expect(queries).toHaveLength(1)
  return render(queries[0]!)
}

describe('whose usage it reads', () => {
  it('the people placed in the units now, joined to their rows in the daily rollup', async () => {
    const { flat } = await statementFor(platform)
    expect(flat).toContain('FROM teammate pt JOIN v_org_unit_cost_owner pc ON pc.org_unit_id = pt.org_unit_id')
    expect(flat).toContain('JOIN usage_rollup_daily r ON r.teammate_id = p.teammate_id')
  })

  it('reads the rollup through the Microsoft gate, so Microsoft rows leave with the switch or the tenant', async () => {
    const { text } = await statementFor(platform)
    expect(text).toContain("WHERE tool <> 'm365-copilot' OR (SELECT public.m365_usage_visible())")
  })

  it('never the per-unit aggregate or the row\'s own unit columns', async () => {
    const { flat } = await statementFor(platform)
    expect(flat).not.toContain('usage_unit_daily')
    expect(flat).not.toContain('r.cost_owning_unit_id')
    expect(flat).not.toContain('r.org_unit_id')
    expect(flat).not.toContain('r.region_id')
  })

  it('reaches exactly the units it was given, as parameters, over whole days', async () => {
    const { flat, params } = await statementFor(platform)
    expect(flat).toContain('WHERE pc.cost_owning_unit_id = ANY(ARRAY[$')
    expect(flat).toContain('WHERE ou.id = ANY(ARRAY[$')
    expect(params.filter((p) => p === FIN)).toHaveLength(2)
    expect(params.filter((p) => p === OPS)).toHaveLength(2)
    expect(params).toContain('2026-10-01')
    expect(params).toContain('2026-11-01')
    expect(flat).toMatch(/r\.day >= \$\d+::date AND r\.day < \$\d+::date/)
    expect(flat).not.toContain(FIN)
    expect(flat).not.toContain('2026-10-01')
  })

  it('asks for nothing when there are no units', async () => {
    const { db, queries } = recordingDb()
    expect((await fetchUnitPeopleUsage(db, platform, [], WINDOW)).size).toBe(0)
    expect(queries).toHaveLength(0)
  })
})

describe('the four parts', () => {
  it('assigned is its own part: neither tagged part reads an assigned row', async () => {
    const { flat } = await statementFor(platform)
    expect(flat).toContain(
      "FILTER ( WHERE r.basis = 'own-tag' OR (r.basis = 'before-basis' AND r.project_id IS NOT NULL)), 0) AS own_tag",
    )
    expect(flat).toContain("FILTER (WHERE r.basis = 'own-default'), 0) AS own_default")
    expect(flat).toContain("FILTER (WHERE r.basis = 'assigned'), 0) AS assigned")
    expect(flat).toContain(
      "FILTER ( WHERE r.basis = 'none' OR (r.basis = 'before-basis' AND r.project_id IS NULL)), 0) AS not_broken_down",
    )
    expect(flat.match(/'assigned'/g)).toHaveLength(1)
  })

  it('every basis the rollup can hold is in exactly one part', async () => {
    const { flat } = await statementFor(platform)
    for (const basis of ['own-tag', 'own-default', 'assigned', 'none']) {
      expect(flat.match(new RegExp(`r\\.basis = '${basis}'`, 'g')), basis).toHaveLength(1)
    }
    expect(flat.match(/r\.basis = 'before-basis'/g)).toHaveLength(2)
  })
})

describe('"may assign"', () => {
  it('a platform admin: any live unit that is not a holding unit', async () => {
    const { flat, params } = await statementFor(platform)
    expect(flat).toMatch(/\(ou\.retired_at IS NULL AND ou\.unit_type <> \$\d+ AND TRUE\) AS can_assign/)
    expect(params).toContain('holding')
  })

  it('a region admin: their own region only', async () => {
    const { flat, params } = await statementFor(regionAdmin)
    expect(flat).toMatch(/AND \(ou\.region_id = \$\d+::uuid\)\) AS can_assign/)
    expect(params).toContain(REGION)
  })

  it('anyone else: only through a Business Unit they own, in that unit\'s region', async () => {
    const { flat, params } = await statementFor(developer)
    expect(flat).toContain('FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id')
    expect(flat).toContain('bu.region_id = ou.region_id AND ou.path <@ bu.path')
    expect(params).toContain(ME)
  })
})

describe('what it returns', () => {
  it('one figure per unit, as numbers, whatever the driver returned them as', async () => {
    const { db } = recordingDb([
      {
        unit_id: FIN, can_assign: true, total: '48200.000000', own_tag: '6748', own_default: '2000.5',
        assigned: '30000', not_broken_down: '9451.5', people: 236, signed_in: 24, no_amount: 0,
      },
      {
        unit_id: OPS, can_assign: false, total: 0, own_tag: 0, own_default: 0,
        assigned: 0, not_broken_down: 0, people: 0, signed_in: 0, no_amount: 0,
      },
    ])
    const got = await fetchUnitPeopleUsage(db, platform, [FIN, OPS], WINDOW)
    expect(got.get(FIN)).toEqual({
      totalUsd: 48200,
      ownTagUsd: 6748,
      ownDefaultUsd: 2000.5,
      assignedUsd: 30000,
      notBrokenDownUsd: 9451.5,
      peopleWithUsage: 236,
      peopleSignedIn: 24,
      peopleNoAmount: 0,
      canAssign: true,
    })
    expect(got.get(OPS)).toEqual({
      totalUsd: 0,
      ownTagUsd: 0,
      ownDefaultUsd: 0,
      assignedUsd: 0,
      notBrokenDownUsd: 0,
      peopleWithUsage: 0,
      peopleSignedIn: 0,
      peopleNoAmount: 0,
      canAssign: false,
    })
  })
})
