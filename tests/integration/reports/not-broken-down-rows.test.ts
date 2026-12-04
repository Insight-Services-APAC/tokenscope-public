// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { routeEvent } from '../helpers/route-event'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { fetchCostCentreBurnDrivers } from '../../../server/reporting/cost-centres'
import { fetchBudgetAxis, UNTAGGED_KEY, UNTAGGED_LABEL } from '../../../server/reporting/engine/budget-axis'
import {
  NO_PROJECT_ROW_KEY,
  NO_PROJECT_ROW_LABEL,
  NO_PROJECT_ROW_NOTE,
  NOT_BROKEN_DOWN_ROW_KEY,
  NOT_BROKEN_DOWN_ROW_LABEL,
  UNALLOCATED_BUDGET_KEY,
  driverCsvLabel,
  notBrokenDownNote,
} from '../../../shared/reports/vocabulary'
import ownerHandler from '../../../server/api/v1/me/cost-centres.get'
import type { Session } from '../../../server/utils/auth'

let t: TestDb
const id = { region: '', root: '', unit: '', project: '', owner: '', user: '', claudeOnly: '', copilotOnly: '' }
let window: { startIso: string; endIso: string }
let day = ''

async function person(email: string, signedIn: boolean): Promise<string> {
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, signed_in_at)
    VALUES (${'oid-' + email}, ${email}, ${email}, ${id.region}::uuid, ${id.unit}::uuid,
            CASE WHEN ${signedIn} THEN now() - interval '60 days' END)
    RETURNING id::text AS id`
  return row!.id
}

async function providerDay(teammateId: string, tool: string, usd: number): Promise<void> {
  await t.client`
    INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${teammateId}::uuid, ${day}::date, ${tool}, 0, 0, ${usd}, 'anthropic-analytics-api',
            ${id.region}::uuid, ${id.unit}::uuid, ${id.unit}::uuid, 'ingest-snapshot')`
}

async function copilotDay(teammateId: string, usd: number): Promise<void> {
  await t.client`
    INSERT INTO reconciliation_record
      (teammate_id, provider, enterprise_ref, period_date, category, scope,
       region_id, org_unit_id, cost_owning_unit_id, actual_usd, otel_attributed_usd, delta_usd,
       spend_class, disposition, status)
    VALUES (${teammateId}::uuid, 'github', 'ent', ${day}::date, 'copilot_interactive', 'teammate',
            ${id.region}::uuid, ${id.unit}::uuid, ${id.unit}::uuid, ${usd}, 0, ${usd},
            'billed', 'untagged', 'proposed')`
}

const rowOf = (rows: { key: string }[], key: string) => rows.find((r) => r.key === key)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [clock] = await t.client<{ day: string; start_iso: string; end_iso: string }[]>`
    SELECT (date_trunc('month', now() AT TIME ZONE 'UTC'))::date::text AS day,
           to_char(date_trunc('month', now() AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS start_iso,
           to_char(date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS end_iso`
  day = clock!.day
  window = { startIso: clock!.start_iso, endIso: clock!.end_iso }

  const [region] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('nb', 'NB region') RETURNING id::text AS id`
  id.region = region!.id
  const [root] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${id.region}::uuid, 'nb'::ltree, 'default', 'NB (default)', 'bu', true) RETURNING id::text AS id`
  id.root = root!.id
  const [unit] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${id.region}::uuid, ${id.root}::uuid, 'nb.unit'::ltree, 'nb-unit', 'NB unit', 'bu', true)
    RETURNING id::text AS id`
  id.unit = unit!.id
  const [project] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('NB-P', 'nb-p-hash', 'NB project', 'billable', ${id.region}::uuid, ${id.unit}::uuid)
    RETURNING id::text AS id`
  id.project = project!.id

  id.owner = await person('owner@nb.test', true)
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${id.unit}::uuid, ${id.owner}::uuid)`

  id.user = await person('user@nb.test', true)
  const [device] = await t.client<{ instance_id: string }[]>`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, attestation_state, identity_state)
    VALUES (gen_random_uuid(), 'p-user', ${id.user}::uuid, 'claude-code', ${id.region}::uuid, ${id.unit}::uuid,
            'unassigned', 'confirmed')
    RETURNING instance_id::text AS instance_id`
  await t.client`
    INSERT INTO attribution_record
      (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
       tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis,
       ts_event, claude_session_id, identity_state, billing_lane)
    VALUES (${device!.instance_id}::uuid, ${id.user}::uuid, ${id.project}::uuid, ${id.region}::uuid,
            ${id.unit}::uuid, ${id.unit}::uuid, 'claude-code', 'claude-sonnet-4-5', 'output', 1000, 6,
            'tier-1', 'estimated', ${day}::date::timestamp AT TIME ZONE 'UTC' + interval '1 minute',
            gen_random_uuid()::text, 'confirmed', 'provider-billed')`
  await providerDay(id.user, 'claude-code', 10)
  await providerDay(id.user, 'claude-ai', 2)

  id.claudeOnly = await person('claude-only@nb.test', false)
  await providerDay(id.claudeOnly, 'claude-code', 7)
  await providerDay(id.claudeOnly, 'claude-ai', 3)
  id.copilotOnly = await person('copilot-only@nb.test', false)
  await copilotDay(id.copilotOnly, 5)

  await reconcileUnaccountedUsage(t.db, { startDate: day, endDate: day, sweepDismissals: false })
  await buildUsageRollup(t.db)
}, 240_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the fixture', () => {
  it('holds a rest-of-day row for the signed-in person and none for the others', async () => {
    const rows = await t.client<{ teammate_id: string; cost: string }[]>`
      SELECT teammate_id::text AS teammate_id, cost_usd::text AS cost FROM unaccounted_usage`
    expect([...rows]).toEqual([{ teammate_id: id.user, cost: '4.000000' }])
  })
})

describe("a Business Unit's project breakdown", () => {
  it('shows the project, what cannot be put on a project and what is not broken down yet, largest first', async () => {
    const result = await t.db.transaction((tx) =>
      fetchCostCentreBurnDrivers(tx as never, id.unit, window, 'project', 23),
    )
    expect(result.rows.map((r) => [r.key, r.label, r.usd, r.note])).toEqual([
      [NOT_BROKEN_DOWN_ROW_KEY, NOT_BROKEN_DOWN_ROW_LABEL, 12, 'From 2 people who have not signed in'],
      [id.project, 'NB project', 6, undefined],
      [NO_PROJECT_ROW_KEY, NO_PROJECT_ROW_LABEL, 5, NO_PROJECT_ROW_NOTE],
    ])
    expect(result.headlineUsd).toBe(23)
    expect(result.rows.reduce((n, r) => n + r.usd, 0)).toBe(23)
    for (const key of [NO_PROJECT_ROW_KEY, NOT_BROKEN_DOWN_ROW_KEY]) {
      const row = rowOf(result.rows, key)!
      expect(row).not.toHaveProperty('budgetUsd')
      expect(row).not.toHaveProperty('scopeShareUsd')
      expect(row).not.toHaveProperty('dims')
    }
  })

  it('the untagged rest of day is not in the unit burn: it is on the people side, as before', async () => {
    const [row] = await t.client<{ burn: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS burn FROM v_complete_usage_current
       WHERE cost_owning_unit_id = ${id.unit}::uuid`
    expect(Number(row!.burn)).toBe(23)
  })
})

describe('the Region project breakdown', () => {
  it('usage lens: "Untagged" is only what a signed-in person could tag; the other two are their own rows', async () => {
    const result = await t.db.transaction((tx) => fetchBudgetAxis(tx as never, sql`TRUE`, window, 'usage'))
    expect(result.rows.map((r) => [r.key, r.label, r.usd, r.note])).toEqual([
      [id.project, 'NB project', 6, undefined],
      [UNTAGGED_KEY, UNTAGGED_LABEL, 4, undefined],
      [NOT_BROKEN_DOWN_ROW_KEY, NOT_BROKEN_DOWN_ROW_LABEL, 12, notBrokenDownNote(2)],
      [NO_PROJECT_ROW_KEY, NO_PROJECT_ROW_LABEL, 5, NO_PROJECT_ROW_NOTE],
    ])
    expect(result.headlineUsd).toBe(27)
    expect(result.rows.reduce((n, r) => n + r.usd, 0)).toBe(27)
    expect(result.unallocatedUsd).toBe(21)
  })

  it('chargeback lens: one row, because none of it has landed on a budget', async () => {
    const result = await t.db.transaction((tx) => fetchBudgetAxis(tx as never, sql`TRUE`, window, 'chargeback'))
    const noProject = result.rows.filter((r) => r.key !== id.project)
    expect(noProject.map((r) => [r.key, r.usd])).toEqual([[UNALLOCATED_BUDGET_KEY, 21]])
  })
})

describe("the owner's Business Unit page", () => {
  it('names the two parts of the provider usage homed to the unit', async () => {
    const session = {
      teammateId: id.owner,
      email: 'owner@nb.test',
      displayName: 'Owner',
      role: 'developer',
      regionId: id.region,
      orgPath: 'nb.unit',
      issuedAt: new Date().toISOString(),
    } as unknown as Session
    const res = (await ownerHandler(routeEvent({ method: 'GET', session }) as never)) as unknown as {
      cost_centres: {
        code: string
        reconciliation: { ingest_only_usd: string; not_broken_down_usd: string; not_broken_down_people: number }
      }[]
    }
    const card = res.cost_centres.find((c) => c.code === 'nb-unit')!
    expect(card.reconciliation.ingest_only_usd).toBe('17.00')
    expect(card.reconciliation.not_broken_down_usd).toBe('12.00')
    expect(card.reconciliation.not_broken_down_people).toBe(2)
  })
})

describe('the words', () => {
  it('one person is "has", several are "have"', () => {
    expect(notBrokenDownNote(1)).toBe('From 1 person who has not signed in')
    expect(notBrokenDownNote(1200)).toBe('From 1,200 people who have not signed in')
  })

  it('an exported row carries its note, so a CSV says what the screen says', () => {
    expect(driverCsvLabel({ label: NOT_BROKEN_DOWN_ROW_LABEL, note: notBrokenDownNote(2) })).toBe(
      'Not broken down yet (from 2 people who have not signed in)',
    )
    expect(driverCsvLabel({ label: NO_PROJECT_ROW_LABEL, note: NO_PROJECT_ROW_NOTE })).toBe(
      'Not on a project (chat and agent usage that cannot be put on a project)',
    )
    expect(driverCsvLabel({ label: 'NB project' })).toBe('NB project')
  })
})
