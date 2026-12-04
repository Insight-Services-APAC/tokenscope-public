// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  seedKnownOutcomeCompany,
  seedAbDecompositionPlantings,
  seedUnhomedCausePlantings,
  type KnownOutcomeIds,
  KO_MAY_WINDOW,
  KO_JUN_WINDOW,
} from '../helpers/known-outcome-fixture'
import { computeAbDecomposition } from '../../../server/usage/ab-decomposition'
import {
  computeUnhomedCauses,
  UNHOMED_WORKLIST_CAP,
  type UnhomedCause,
  type UnhomedProbeResult,
} from '../../../server/usage/unhomed-causes'

const CAP = UNHOMED_WORKLIST_CAP

let t: TestDb
let ids: KnownOutcomeIds

const MAY = '2026-05'
const JUN = '2026-06'

const usd = (r: UnhomedProbeResult, cause: UnhomedCause): string =>
  r.causes.find((c) => c.cause === cause)!.usd

beforeAll(async () => {
  t = await startTestDb()
  ids = await seedKnownOutcomeCompany(t)
  await seedAbDecompositionPlantings(t, ids)
  await seedUnhomedCausePlantings(t, ids)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('unhomed cause split', () => {
  it('reconciles to the authoritative total with a residual of exactly zero', async () => {
    const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)

    expect(r.causes.map((c) => c.cause)).toEqual([
      'no-region',
      'region-no-unit',
      'no-cost-owning-ancestor',
      'pooled-copilot',
    ])

    expect(usd(r, 'no-region')).toBe('46.000000')
    expect(usd(r, 'region-no-unit')).toBe('34.000000')
    expect(usd(r, 'no-cost-owning-ancestor')).toBe('26.000000')
    expect(usd(r, 'pooled-copilot')).toBe('37.000000')

    const micros = (v: string) => BigInt(Math.round(Number(v) * 1_000_000))
    const summed =
      micros(usd(r, 'no-region')) +
      micros(usd(r, 'region-no-unit')) +
      micros(usd(r, 'no-cost-owning-ancestor')) +
      micros(usd(r, 'pooled-copilot')) +
      micros(r.residualUsd)
    expect(summed).toBe(micros(r.unhomedUsd))
    expect(r.unhomedUsd).toBe('143.000000')

    expect(r.residualUsd).toBe('0.000000')
    expect(r.reconciles).toBe(true)

    const ab = await computeAbDecomposition(t.db, KO_MAY_WINDOW)
    expect(r.unhomedUsd).toBe(ab.diagnostics.unhomedChargeUsd)

    expect(r.chargeableUsd).toBe(ab.sectionB)
  })

  it('the sentinel is a real row, so a NULL-region bucket would read $0.00 forever', async () => {
    const [{ n: nullRegionTeammates }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM teammate WHERE region_id IS NULL`
    const [{ n: nullUnitTeammates }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM teammate WHERE org_unit_id IS NULL`
    expect(Number(nullRegionTeammates)).toBe(0)
    expect(Number(nullUnitTeammates)).toBe(0)

    const [{ n: sentinelRegions }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM region WHERE code = '__unassigned__'`
    const [{ n: holdingNodes }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM org_unit WHERE code = '__UNPLACED__' AND unit_type = 'holding'`
    expect(Number(sentinelRegions)).toBe(1)
    expect(Number(holdingNodes)).toBe(3)

    const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    expect(Number(usd(r, 'no-region'))).toBeGreaterThan(0)
    expect(Number(usd(r, 'region-no-unit'))).toBeGreaterThan(0)
  })

  it('counts people, units and organisations — never view rows', async () => {
    const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    const row = (c: UnhomedCause) => r.causes.find((x) => x.cause === c)!

    const [{ n: frankViewRows }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM v_finance_bill_chargeback b
      JOIN teammate t ON t.id = b.teammate_id
      WHERE t.email = 'frank@ko.test'
        AND b.period_date >= '2026-05-01'::date AND b.period_date < '2026-06-01'::date`
    expect(Number(frankViewRows)).toBe(2)

    const noRegion = row('no-region')
    expect(noRegion.countKind).toBe('teammates')
    expect(noRegion.count).toBe(1)

    const ancestor = row('no-cost-owning-ancestor')
    expect(ancestor.countKind).toBe('org-units')
    expect(ancestor.count).toBe(1)
    expect(ancestor.secondaryKind).toBe('teammates')
    expect(ancestor.secondaryCount).toBe(2)

    const pooled = row('pooled-copilot')
    expect(pooled.countKind).toBe('provider-organisations')
    expect(pooled.count).toBe(2)

    expect(pooled.placementFailure).toBe(false)
    expect(row('no-region').placementFailure).toBe(true)
    expect(row('region-no-unit').placementFailure).toBe(true)
    expect(ancestor.placementFailure).toBe(true)
  })

  it('drills to the thing you would actually fix, naming it', async () => {
    const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    const wl = (c: UnhomedCause) => r.worklists.find((w) => w.cause === c)!

    const people = wl('no-region')
    expect(people.rows).toHaveLength(1)
    expect(people.rows[0]!.kind).toBe('teammate')
    expect(people.rows[0]!.label).toBe('Frank Unplaced')
    expect(people.rows[0]!.sublabel).toBe('frank@ko.test')
    expect(people.rows[0]!.usd).toBe('46.000000')
    expect(people.rows[0]!.region).toBe('Unassigned · Unplaced')
    expect(wl('region-no-unit').rows[0]!.region).toBe('APAC · Unplaced')

    const units = wl('no-cost-owning-ancestor')
    expect(units.rows).toHaveLength(1)
    expect(units.rows[0]!.kind).toBe('org-unit')
    expect(units.rows[0]!.label).toBe('Orphan BU (no cost-owning ancestor)')
    expect(units.rows[0]!.sublabel).toBe('orphan')
    expect(units.rows[0]!.region).toBe('Orphan Region')
    expect(units.rows[0]!.headcount).toBe(2)
    expect(units.rows[0]!.usd).toBe('26.000000')

    const orgs = wl('pooled-copilot')
    expect(orgs.rows).toHaveLength(2)
    expect(orgs.rows.every((x) => x.kind === 'provider-organisation')).toBe(true)
    expect(orgs.rows[0]!.label).toBe('KO Org (unhomed)')
    expect(orgs.rows[0]!.usd).toBe('29.000000')
    expect(orgs.rows[0]!.sublabel).toBe('KO Enterprise')
    expect(orgs.rows[1]!.label).toBe('Enterprise residual (no organisation on the invoice)')
    expect(orgs.rows[1]!.sublabel).toBe('KO Enterprise')
    expect(orgs.rows[1]!.usd).toBe('8.000000')

    for (const c of ['no-region', 'region-no-unit', 'no-cost-owning-ancestor', 'pooled-copilot'] as const) {
      const w = wl(c)
      expect(w.shown).toBeLessThanOrEqual(CAP)
      expect(w.shown).toBe(w.total)
      expect(w.bucketUsd).toBe(usd(r, c))
      expect(w.shownUsd).toBe(w.bucketUsd)
    }
  })

  it('orders the drill by dollars, not by the text of the dollars', async () => {
    const r = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    const wl = (c: UnhomedCause) => r.worklists.find((w) => w.cause === c)!

    for (const c of ['no-region', 'region-no-unit', 'no-cost-owning-ancestor'] as const) {
      const amounts = wl(c).rows.map((x) => Number(x.usd))
      expect(amounts.length).toBeGreaterThan(1)
      for (let i = 1; i < amounts.length; i++) {
        expect(amounts[i - 1]!, `${c} row ${i - 1} vs ${i}`).toBeGreaterThan(amounts[i]!)
      }
    }

    expect(wl('no-cost-owning-ancestor').rows.map((x) => x.usd)).toEqual([
      '124.000000', '98.000000', '13.000000',
    ])
    expect(wl('no-cost-owning-ancestor').rows.map((x) => x.sublabel)).toEqual([
      'inverted-parent', 'orphan-b', 'retired-child',
    ])

    expect(wl('region-no-unit').rows.map((x) => x.usd)).toEqual([
      '12.000000', '11.000000', '10.000000', '9.000000', '8.000000',
    ])
    expect(wl('no-region').rows[0]!.usd).toBe('115.000000')
    expect(wl('no-region').rows.map((x) => x.usd)).not.toContain('95.000000')
    expect(wl('no-region').rows.at(-1)!.usd).toBe('96.000000')
  })

  it('caps the drill and discloses exactly what it is not showing', async () => {
    const r = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    const w = r.worklists.find((x) => x.cause === 'no-region')!

    expect(w.total).toBeGreaterThan(CAP)
    expect(w.total).toBe(25)
    expect(w.shown).toBe(CAP)
    expect(w.rows).toHaveLength(CAP)

    expect(Number(w.shownUsd)).toBeLessThan(Number(w.bucketUsd))
    expect(w.shownUsd).toBe('2110.000000')
    expect(w.bucketUsd).toBe('2575.000000')
    expect(w.bucketUsd).toBe(usd(r, 'no-region'))
    const summed = w.rows.reduce((acc, x) => acc + Math.round(Number(x.usd) * 1e6), 0)
    expect(summed).toBe(Math.round(Number(w.shownUsd) * 1e6))

    const fits = r.worklists.find((x) => x.cause === 'region-no-unit')!
    expect(fits.shown).toBe(fits.total)
    expect(fits.shownUsd).toBe(fits.bucketUsd)
  })

  it('counts the people and the regions behind region-no-unit separately', async () => {
    const r = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    const row = r.causes.find((x) => x.cause === 'region-no-unit')!
    expect(row.countKind).toBe('teammates')
    expect(row.count).toBe(5)
    expect(row.secondaryKind).toBe('regions')
    expect(row.secondaryCount).toBe(2)
    expect(row.secondaryCount).not.toBe(row.count)
  })

  it('lands a teammate whose only cost-owning ancestor is RETIRED in that bucket', async () => {
    const before = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    expect(usd(before, 'no-cost-owning-ancestor')).toBe('235.000000')
    expect(before.reconciles).toBe(true)
    const w = before.worklists.find((x) => x.cause === 'no-cost-owning-ancestor')!
    const ivanRow = w.rows.find((x) => x.sublabel === 'retired-child')!
    expect(ivanRow.usd).toBe('13.000000')
    expect(ivanRow.headcount).toBe(1)
    expect(before.unhomedUsd).toBe('2860.000000')

    await t.client`UPDATE org_unit SET retired_at = NULL WHERE code = 'retired-root'`
    try {
      const after = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
      expect(usd(after, 'no-cost-owning-ancestor')).toBe('222.000000')
      expect(after.unhomedUsd).toBe('2847.000000')
      const afterRows = after.worklists.find((x) => x.cause === 'no-cost-owning-ancestor')!.rows
      expect(afterRows.map((x) => x.sublabel)).toEqual(['inverted-parent', 'orphan-b'])
      expect(after.residualUsd).toBe('0.000000')
      expect(after.reconciles).toBe(true)
      expect(after.chargeableUsd).toBe(before.chargeableUsd)
    } finally {
      await t.client`UPDATE org_unit SET retired_at = now() WHERE code = 'retired-root'`
    }

    const restored = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    expect(restored.unhomedUsd).toBe('2860.000000')
  })

  it('a cost-owning unit in ANOTHER region at a colliding path does not home or reclassify anyone', async () => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      SELECT id, 'orphanb'::ltree, 'collider-orphanb', 'EMEA Collider', 'bu', true FROM region WHERE code = 'emea'`
    try {
      const r = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
      expect(usd(r, 'no-cost-owning-ancestor')).toBe('235.000000')
      expect(r.unhomedUsd).toBe('2860.000000')
      expect(r.residualUsd).toBe('0.000000')
      expect(r.reconciles).toBe(true)
      const rows = r.worklists.find((x) => x.cause === 'no-cost-owning-ancestor')!.rows
      expect(rows.map((x) => x.sublabel)).toContain('orphan-b')
    } finally {
      await t.client`DELETE FROM org_unit WHERE code = 'collider-orphanb'`
    }
  })

  it('reads ancestry upward: a cost-owning CHILD does not home a team', async () => {
    const r = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)

    const [{ n: costOwningChildren }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM org_unit child
      JOIN org_unit parent ON parent.id = child.parent_id
      WHERE parent.code = 'inverted-parent'
        AND child.is_cost_owning_unit AND child.retired_at IS NULL`
    expect(Number(costOwningChildren)).toBe(1)

    const row = r.worklists
      .find((x) => x.cause === 'no-cost-owning-ancestor')!
      .rows.find((x) => x.sublabel === 'inverted-parent')!
    expect(row.usd).toBe('124.000000')
    expect(row.headcount).toBe(1)
    expect(r.residualUsd).toBe('0.000000')
  })

  it('never buckets money that already reached a cost-owning unit', async () => {
    const [{ unit_type: unitType, homed }] = await t.client<{ unit_type: string; homed: string }[]>`
      SELECT ou.unit_type,
             (SELECT COUNT(*)::text FROM v_finance_bill_chargeback b
               WHERE b.teammate_id = tm.id AND b.cost_owning_unit_id IS NOT NULL) AS homed
      FROM teammate tm JOIN org_unit ou ON ou.id = tm.org_unit_id
      WHERE tm.email = 'pia@ko.test'`
    expect(unitType).toBe('holding')
    expect(Number(homed)).toBe(1)

    const r = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    expect(usd(r, 'region-no-unit')).toBe('50.000000')
    expect(r.causes.find((c) => c.cause === 'region-no-unit')!.count).toBe(5)
    expect(
      r.worklists.find((w) => w.cause === 'region-no-unit')!.rows.map((x) => x.sublabel),
    ).not.toContain('pia@ko.test')
    expect(r.residualUsd).toBe('0.000000')
  })

  it('keeps a HOMED overage allocation out of the pooled bucket', async () => {
    const [{ n: homedAllocations }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM copilot_overage_allocation
      WHERE month = '2026-06-01'::date AND cost_owning_unit_id IS NOT NULL`
    expect(Number(homedAllocations)).toBe(1)

    const r = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    expect(usd(r, 'pooled-copilot')).toBe('0.000000')
    expect(r.worklists.find((w) => w.cause === 'pooled-copilot')!.rows).toHaveLength(0)
    expect(r.residualUsd).toBe('0.000000')
    expect(r.reconciles).toBe(true)
  })

  it('counts the placement configuration, distinguishing 0-of-5 from 0-of-0', async () => {
    const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    expect(r.placementConfig).not.toBeNull()

    const [{ n: retiredCou }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM org_unit
      WHERE is_cost_owning_unit AND retired_at IS NOT NULL`
    const [{ n: revokedOwners }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM cou_owner WHERE revoked_at IS NOT NULL`
    const [{ n: ownersOnRetired }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM cou_owner co JOIN org_unit ou ON ou.id = co.org_unit_id
      WHERE co.revoked_at IS NULL AND ou.retired_at IS NOT NULL`
    expect(Number(retiredCou)).toBe(1)
    expect(Number(revokedOwners)).toBe(1)
    expect(Number(ownersOnRetired)).toBe(1)

    expect(r.placementConfig!.activeCostOwningUnits).toBe(6)
    expect(r.placementConfig!.unitsWithCostCentreCode).toBe(0)
    expect(r.placementConfig!.activeOwners).toBe(0)
    expect(r.placementConfig!.unitsWithActiveOwner).toBe(0)
    expect(r.placementConfig!.ownersWithDirectoryIdentity).toBe(0)
  })

  it('moves both counters when placement is actually configured', async () => {
    await t.client`UPDATE org_unit SET cost_centre_code = 'CC-KO-1' WHERE code = 'apac-cto'`
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id)
      SELECT (SELECT id FROM org_unit WHERE code='apac-cto'), ${ids.alice}::uuid`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('bill:00000000-0000-0000-0000-0000000000ff', 'placeholder@ko.test', 'Bill Placeholder',
              ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, true)`
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id)
      SELECT ${ids.uApacDelivery}::uuid, id FROM teammate WHERE email='placeholder@ko.test'`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('provisional:00000000-0000-0000-0000-0000000000fe', 'provisional@ko.test',
              'Provisional Owner', ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, true)`
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id)
      SELECT ${ids.uApacDelivery}::uuid, id FROM teammate WHERE email='provisional@ko.test'`
    try {
      const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
      expect(r.placementConfig!.activeCostOwningUnits).toBe(6)
      expect(r.placementConfig!.unitsWithCostCentreCode).toBe(1)
      expect(r.placementConfig!.activeOwners).toBe(3)
      expect(r.placementConfig!.unitsWithActiveOwner).toBe(2)
      expect(r.placementConfig!.ownersWithDirectoryIdentity).toBe(1)
    } finally {
      await t.client`DELETE FROM cou_owner co
        USING teammate t WHERE t.id = co.teammate_id
          AND t.email IN ('alice@ko.test', 'placeholder@ko.test', 'provisional@ko.test')`
      await t.client`DELETE FROM teammate WHERE email IN ('placeholder@ko.test', 'provisional@ko.test')`
      await t.client`UPDATE org_unit SET cost_centre_code = NULL WHERE code = 'apac-cto'`
    }

    const after = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    expect(after.placementConfig!.activeOwners).toBe(0)
    expect(after.placementConfig!.unitsWithCostCentreCode).toBe(0)
    const [{ n: remaining }] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM cou_owner`
    expect(Number(remaining)).toBe(2)
  })

  it('reads estateFirstMonth from the earlier of BOTH billed sources', async () => {
    const before = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    expect(before.estateFirstMonth).toBe('2026-01')
    expect(before.history.find((h) => h.month === '2025-12')!.state).toBe('not-measured')

    await t.client`INSERT INTO copilot_pool_bill
        (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
         license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
      VALUES ('2025-09-01'::date,
              (SELECT id FROM provider_enterprise WHERE external_id='ko-ent'),
              NULL, NULL, 0, 0, 0, 0, 0)`
    try {
      const after = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
      expect(after.estateFirstMonth).toBe('2025-09')
      expect(after.history.find((h) => h.month === '2025-12')!.state).toBe('no-spend')
      expect(after.unhomedUsd).toBe(before.unhomedUsd)
    } finally {
      await t.client`DELETE FROM copilot_pool_bill WHERE month = '2025-09-01'::date`
    }

    const restored = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    expect(restored.estateFirstMonth).toBe('2026-01')
  })

  it('renders six months with three distinguishable states and their close state', async () => {
    const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    const h = r.history
    expect(h).toHaveLength(6)
    expect(h.map((x) => x.month)).toEqual([
      '2026-05', '2026-04', '2026-03', '2026-02', '2026-01', '2025-12',
    ])
    expect(h.filter((x) => x.selected).map((x) => x.month)).toEqual([MAY])

    expect(h[0]!.state).toBe('measured')
    expect(h[0]!.unhomedUsd).toBe(r.unhomedUsd)
    expect(h[0]!.chargeableUsd).toBe(r.chargeableUsd)
    expect(h[0]!.sharePct).toBeCloseTo((143 / 1459) * 100, 6)
    expect(h[0]!.sharePct).toBeCloseTo(9.801234, 6)

    expect(r.estateFirstMonth).toBe('2026-01')
    for (const m of ['2026-04', '2026-02', '2026-01']) {
      const row = h.find((x) => x.month === m)!
      expect(row.state).toBe('no-spend')
      expect(row.sharePct).toBeNull()
      expect(row.unhomedUsd).toBeNull()
    }

    expect(h[5]!.state).toBe('not-measured')
    expect(h[5]!.sharePct).toBeNull()

    expect(h.find((x) => x.month === '2026-04')!.recorded).toBe(true)
    expect(h.find((x) => x.month === '2026-05')!.recorded).toBe(false)
    expect(h.find((x) => x.month === '2026-03')!.recorded).toBe(false)
  })

  it('never calls a credit-netted month empty while it still holds unhomed money', async () => {
    const r = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    const march = r.history.find((x) => x.month === '2026-03')!

    expect(march.state).not.toBe('no-spend')
    expect(march.state).toBe('measured')
    expect(march.unhomedUsd).toBe('60.000000')
    expect(march.chargeableUsd).toBe('0.000000')
    expect(march.sharePct).toBeNull()

    const [{ rows: marchRows, net }] = await t.client<{ rows: string; net: string }[]>`
      SELECT COUNT(*)::text AS rows, COALESCE(SUM(charge_usd), 0)::text AS net
      FROM v_finance_chargeback_month WHERE period_month = '2026-03-01'::date`
    expect(Number(marchRows)).toBe(2)
    expect(Number(net)).toBe(0)
  })

  it('carries money from months other than the anchor', async () => {
    const jun = await computeUnhomedCauses(t.db, KO_JUN_WINDOW, JUN)
    expect(jun.history.map((x) => x.month)).toEqual([
      '2026-06', '2026-05', '2026-04', '2026-03', '2026-02', '2026-01',
    ])

    const mayRow = jun.history.find((x) => x.month === '2026-05')!
    expect(mayRow.selected).toBe(false)
    expect(mayRow.state).toBe('measured')
    expect(mayRow.unhomedUsd).toBe('143.000000')
    expect(mayRow.chargeableUsd).toBe('1459.000000')
    expect(mayRow.sharePct).toBeCloseTo((143 / 1459) * 100, 6)

    expect(jun.history.find((x) => x.month === '2026-03')!.unhomedUsd).toBe('60.000000')
  })

  it('marks only the months that have not finished as partial', async () => {
    const midMay = await computeUnhomedCauses(
      t.db, KO_MAY_WINDOW, MAY, new Date('2026-05-15T12:00:00.000Z'),
    )
    expect(midMay.history.find((x) => x.month === '2026-05')!.partial).toBe(true)
    expect(midMay.history.filter((x) => x.partial).map((x) => x.month)).toEqual(['2026-05'])

    const afterMay = await computeUnhomedCauses(
      t.db, KO_MAY_WINDOW, MAY, new Date('2026-07-01T00:00:00.000Z'),
    )
    expect(afterMay.history.some((x) => x.partial)).toBe(false)
  })

  it('contains a failed sub-read to its own section, inside a transaction', async () => {
    await t.client.unsafe('ALTER TABLE cou_owner RENAME TO cou_owner_hidden')
    await t.client.unsafe('ALTER TABLE reporting_snapshot RENAME TO reporting_snapshot_hidden')
    try {
      const r = await t.db.transaction(async (tx) =>
        computeUnhomedCauses(tx, KO_MAY_WINDOW, MAY),
      )

      expect(r.placementConfig).toBeNull()
      expect(r.history.map((h) => h.recorded)).toEqual([null, null, null, null, null, null])

      expect(r.unhomedUsd).toBe('143.000000')
      expect(r.chargeableUsd).toBe('1459.000000')
      expect(r.residualUsd).toBe('0.000000')
      expect(r.reconciles).toBe(true)
      expect(usd(r, 'pooled-copilot')).toBe('37.000000')
      expect(r.worklists.find((w) => w.cause === 'no-region')!.rows).toHaveLength(1)
      expect(r.history).toHaveLength(6)
      expect(r.history[0]!.unhomedUsd).toBe('143.000000')
      expect(r.estateFirstMonth).toBe('2026-01')
    } finally {
      await t.client.unsafe('ALTER TABLE cou_owner_hidden RENAME TO cou_owner')
      await t.client.unsafe('ALTER TABLE reporting_snapshot_hidden RENAME TO reporting_snapshot')
    }

    const healed = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    expect(healed.placementConfig).not.toBeNull()
    expect(healed.history.find((h) => h.month === '2026-04')!.recorded).toBe(true)
  })

  it('refuses the split when the window makes the total and the buckets disagree', async () => {
    const oneDay = { startIso: '2026-05-21T00:00:00.000Z', endIso: '2026-05-22T00:00:00.000Z' }
    const r = await computeUnhomedCauses(t.db, oneDay, MAY)

    expect(r.unhomedUsd).toBe('0.000000')
    expect(usd(r, 'no-region')).toBe('46.000000')
    expect(usd(r, 'region-no-unit')).toBe('34.000000')
    expect(usd(r, 'no-cost-owning-ancestor')).toBe('9.000000')
    expect(r.residualUsd).toBe('-89.000000')
    expect(r.reconciles).toBe(false)
  })

  it('lands an unclassifiable §B arm in the residual and suppresses the split', async () => {
    const [{ def }] = await t.client<{ def: string }[]>`
      SELECT pg_get_viewdef('v_finance_chargeback_month'::regclass, true) AS def`
    const body = def.trim().replace(/;\s*$/, '')
    try {
      await t.client.unsafe(`
        CREATE OR REPLACE VIEW v_finance_chargeback_month AS
        ${body}
        UNION ALL
        SELECT NULL::uuid, NULL::uuid, 'claude-code'::text, '2026-05-01'::date, 61::numeric`)
      await t.client.unsafe(`ALTER VIEW v_finance_chargeback_month SET (security_invoker = true)`)

      const broken = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
      expect(broken.unhomedUsd).toBe('204.000000')
      expect(usd(broken, 'no-region')).toBe('46.000000')
      expect(usd(broken, 'region-no-unit')).toBe('34.000000')
      expect(usd(broken, 'no-cost-owning-ancestor')).toBe('26.000000')
      expect(usd(broken, 'pooled-copilot')).toBe('37.000000')
      expect(broken.residualUsd).toBe('61.000000')
      expect(broken.reconciles).toBe(false)
    } finally {
      await t.client.unsafe(`CREATE OR REPLACE VIEW v_finance_chargeback_month AS ${body}`)
      await t.client.unsafe(`ALTER VIEW v_finance_chargeback_month SET (security_invoker = true)`)
    }

    const restored = await computeUnhomedCauses(t.db, KO_MAY_WINDOW, MAY)
    expect(restored.unhomedUsd).toBe('143.000000')
    expect(restored.residualUsd).toBe('0.000000')
    expect(restored.reconciles).toBe(true)
  })
})
