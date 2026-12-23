import type { TestDb } from './db'

const id = (n: string): string => `9a1e0000-0000-4000-8000-000000000${n}`

export const BILL = {
  regionA: id('101'),
  regionB: id('102'),
  buA: id('1a1'),
  buB: id('1b1'),
  buC: id('1c1'),
  plain: id('1d1'),
  alice: id('1a2'),
  bob: id('1b2'),
  carol: id('1c2'),
  dave: id('1d2'),
  admin: id('1f2'),
  enterprise: id('1e1'),
  enterprise2: id('1e3'),
  org: id('1e2'),
  org2: id('1e4'),
} as const

// why(invariant): two months, two regions, a person with no Business Unit, an exempt row, a tool no provider lists, a Copilot usage tool, and a pooled bill with an allocation, an unsettled month and a line with no unit.
export async function seedBillEstate(client: TestDb['client']): Promise<void> {
  const b = BILL
  await client`INSERT INTO region (id, code, display_name) VALUES (${b.regionA}::uuid, 'ba', 'Bill A'), (${b.regionB}::uuid, 'bb', 'Bill B')`
  await client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      (${b.buA}::uuid, ${b.regionA}::uuid, 'bua', 'bua', 'Unit A', 'bu', TRUE),
      (${b.buB}::uuid, ${b.regionA}::uuid, 'bub', 'bub', 'Unit B', 'bu', TRUE),
      (${b.buC}::uuid, ${b.regionB}::uuid, 'buc', 'buc', 'Unit C', 'bu', TRUE),
      (${b.plain}::uuid, ${b.regionA}::uuid, 'plain', 'plain', 'No unit', 'team', FALSE)`
  const people: [string, string, string, string, string][] = [
    [b.alice, 'alice@bill.test', b.regionA, b.buA, 'developer'],
    [b.bob, 'bob@bill.test', b.regionA, b.buB, 'developer'],
    [b.carol, 'carol@bill.test', b.regionB, b.buC, 'developer'],
    [b.dave, 'dave@bill.test', b.regionA, b.plain, 'developer'],
    [b.admin, 'admin@bill.test', b.regionA, b.buA, 'platform-admin'],
  ]
  for (const [pid, email, region, unit, role] of people) {
    await client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
      VALUES (${pid}::uuid, ${'oid-' + email}, ${email}, ${email}, ${region}::uuid, ${unit}::uuid, ${role}, TRUE)`
  }
  const spend: [string, string, string, number, boolean][] = [
    [b.alice, '2026-06-10', 'claude-code', 41.123456, false],
    [b.alice, '2026-07-02', 'claude-code', 100.5, false],
    [b.alice, '2026-07-02', 'claude-ai', 7.333333, false],
    [b.alice, '2026-07-03', 'claude-code', 9.999999, false],
    [b.alice, '2026-07-03', 'copilot-cli', 5, false],
    [b.bob, '2026-06-11', 'claude-code', 3.000001, false],
    [b.bob, '2026-07-04', 'claude-code', 12, false],
    [b.bob, '2026-07-05', 'claude-cowork', 4, true],
    [b.bob, '2026-07-05', 'mystery-tool', 2.5, false],
    [b.carol, '2026-07-04', 'claude-code', 20.25, false],
    [b.carol, '2026-06-30', 'claude-code', 6, false],
    [b.dave, '2026-07-06', 'claude-code', 3.21, false],
    [b.dave, '2026-07-07', 'claude-design', 1.000007, false],
    [b.admin, '2026-07-08', 'claude-code', 8, false],
  ]
  for (const [pid, day, tool, usd, exempt] of spend) {
    await client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt, governance_verdict_source)
      VALUES (${pid}::uuid, ${day}::date, ${tool}, 100, 50, ${usd}, 'anthropic-analytics-api', ${exempt}, ${exempt ? 'governance:tracked' : null})`
  }
  for (const [eid, oid, ext, unit] of [[b.enterprise, b.org, 'one', b.buA], [b.enterprise2, b.org2, 'two', b.buC]] as const) {
    await client`INSERT INTO provider_enterprise (id, provider, external_id, display_name) VALUES (${eid}::uuid, 'github', ${'bill-' + ext}, ${'Ent ' + ext})`
    await client`INSERT INTO provider_org (id, provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
      VALUES (${oid}::uuid, 'github', ${'org-' + ext}, ${'Org ' + ext}, ${eid}::uuid, ${unit}::uuid)`
  }
  const bill = async (month: string, ent: string, org: string | null, unit: string | null, seats: number | null, license: number | null, gross: number | null, overage: number | null, unclassified: number) => {
    await client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, usage_gross_usd, overage_net_usd, unclassified_net_usd, included_allowance_usd)
      VALUES (${month}::date, ${ent}::uuid, ${org}::uuid, ${unit}::uuid, ${seats}, ${license}, ${gross}, ${overage}, ${unclassified}, 400)`
  }
  await bill('2026-06-01', b.enterprise, b.org, b.buA, 5, 95, 300, 20, 0)
  await bill('2026-07-01', b.enterprise, b.org, b.buA, 5.5, 104.5, 500, 100, 7.5)
  await bill('2026-07-01', b.enterprise, null, null, 2, 38, 10, 0, 0)
  await bill('2026-07-01', b.enterprise2, b.org2, b.buC, null, null, 90, 30, 0)
  const alloc: [string | null, number][] = [[b.buA, 60], [b.buB, 30], [null, 10]]
  for (const [unit, usd] of alloc) {
    await client`INSERT INTO copilot_overage_allocation (provider_enterprise_id, month, cost_owning_unit_id, policy, weight, allocated_usd, overage_net_usd)
      VALUES (${b.enterprise}::uuid, '2026-07-01'::date, ${unit}::uuid, 'consumption-share', 1, ${usd}, 100)`
  }
}
