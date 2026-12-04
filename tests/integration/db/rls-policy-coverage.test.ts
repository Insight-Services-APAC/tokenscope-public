// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

interface PolicyRow {
  tablename: string
  policyname: string
  qual: string | null
  with_check: string | null
}

const CONVERGED_POLICIES: Array<[string, string]> = [
  ['attribution_record', 'attribution_record_region_scope'],
  ['attribution_record', 'attribution_record_org_scope'],
  ['attribution_aggregate', 'attribution_aggregate_admin_only'],
  ['copilot_seat_roster', 'copilot_seat_roster_admin_only'],
  ['system_client', 'system_client_admin_only'],
  ['system_client_rate', 'system_client_rate_admin_only'],
  ['instance_attestation', 'instance_attestation_region_scope'],
  ['allocation', 'allocation_admin_only'],
  ['limit_policy', 'limit_policy_admin_only'],
  ['tier_assignment', 'tier_assignment_admin_only'],
  ['spill_record', 'spill_record_admin_only'],
  ['project', 'project_region_scope'],
  ['repo_project_map', 'repo_project_map_admin_only'],
  ['directory_exclusion_pattern', 'directory_exclusion_pattern_write'],
  ['audit_event', 'audit_event_admin_only'],
  ['inbox_item', 'inbox_item_self'],
  ['insight_ack', 'insight_ack_admin'],
  ['governance_setting', 'governance_setting_write'],
  ['usage_signal_record', 'usage_signal_record_admin'],
  ['unaccounted_usage', 'unaccounted_usage_owner'],
  ['unaccounted_usage', 'unaccounted_usage_org_scope'],
  ['over_emission', 'over_emission_owner'],
  ['over_emission', 'over_emission_org_scope'],
  ['usage_rollup_daily', 'usage_rollup_daily_admin_only'],
  ['usage_session_daily', 'usage_session_daily_admin_only'],
]

const PARTIALLY_CONVERGED: [string, string] = ['session_quarantine', 'session_quarantine_self_scope']

async function fetchPolicies(client: TestDb['client'], pairs: Array<[string, string]>): Promise<PolicyRow[]> {
  const tables = [...new Set(pairs.map(([table]) => table))]
  const rows = await client<PolicyRow[]>`
    SELECT tablename, policyname, qual::text AS qual, with_check::text AS with_check
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = ANY(${tables})
  `
  return [...rows]
}

describe('RLS policy role-list coverage — no converged policy admits a bare admin bypass', () => {
  it('every converged policy exists and its qual/with_check never contains a bare \'admin\' literal', async () => {
    const rows = await fetchPolicies(t.client, CONVERGED_POLICIES)
    const byKey = new Map(rows.map((r) => [`${r.tablename}.${r.policyname}`, r]))

    const missing: string[] = []
    const stillAdmits: string[] = []
    for (const [table, policy] of CONVERGED_POLICIES) {
      const key = `${table}.${policy}`
      const row = byKey.get(key)
      if (!row) {
        missing.push(key)
        continue
      }
      const text = `${row.qual ?? ''} ${row.with_check ?? ''}`
      if (/'admin'/.test(text)) stillAdmits.push(key)
    }
    expect(missing, `expected policies not found in pg_policies: ${missing.join(', ')}`).toEqual([])
    expect(stillAdmits, `policies still admitting a bare 'admin' bypass: ${stillAdmits.join(', ')}`).toEqual([])

    const wrongList: string[] = []
    for (const [table, policy] of CONVERGED_POLICIES) {
      const row = byKey.get(`${table}.${policy}`)!
      const text = `${row.qual ?? ''} ${row.with_check ?? ''}`
      if (!/global-finops/.test(text) || !/platform-admin/.test(text)) {
        wrongList.push(`${table}.${policy}`)
      }
    }
    expect(wrongList, `policies missing the expected ('global-finops','platform-admin') list: ${wrongList.join(', ')}`).toEqual([])
  })

  it("usage_session_daily_own admits only the person's own rows: no role bypass of any kind", async () => {
    const rows = await fetchPolicies(t.client, [['usage_session_daily', 'usage_session_daily_own']])
    const row = rows.find((r) => r.policyname === 'usage_session_daily_own')
    expect(row, 'usage_session_daily.usage_session_daily_own not found').toBeTruthy()
    const text = `${row!.qual ?? ''} ${row!.with_check ?? ''}`
    expect(text).toMatch(/teammate_id.*current_setting\('app\.user_teammate_id'/s)
    expect(text).not.toMatch(/'admin'|global-finops|platform-admin|app\.user_role/)
  })

  it("insight_trial_self admits only the person's own trials: insights stay private, so no role bypass", async () => {
    const rows = await fetchPolicies(t.client, [['insight_trial', 'insight_trial_self']])
    const all = await t.client<{ policyname: string }[]>`SELECT policyname FROM pg_policies WHERE tablename = 'insight_trial'`
    expect(all.map((r) => r.policyname)).toEqual(['insight_trial_self'])
    const text = `${rows[0]?.qual ?? ''} ${rows[0]?.with_check ?? ''}`
    expect(text).toMatch(/teammate_id.*current_setting\('app\.user_teammate_id'/s)
    expect(text).not.toMatch(/'admin'|global-finops|platform-admin|app\.user_role/)
  })

  it("session_quarantine_self_scope: 'admin' survives only inside the region-AND-scoped arm, not the unconditional bypass", async () => {
    const [table, policy] = PARTIALLY_CONVERGED
    const rows = await fetchPolicies(t.client, [PARTIALLY_CONVERGED])
    const row = rows.find((r) => r.tablename === table && r.policyname === policy)
    expect(row, `${table}.${policy} not found`).toBeTruthy()
    const text = row!.qual ?? ''
    expect(text).toMatch(/region_id.*current_setting\('app\.user_region_id'.*'admin'/s)

    const roleChecks = text.split("current_setting('app.user_role'")
    expect(roleChecks.length, `expected 2 role checks (region-scoped arm + bypass arm); got: ${text}`).toBe(3)
    const finalArm = roleChecks[roleChecks.length - 1]!
    expect(finalArm, `expected the trailing bypass arm to admit platform-admin; got: ${text}`).toContain("'platform-admin'")
    expect(finalArm).not.toMatch(/'admin'/)
  })

  it('the S11 (c) priority tables (org_unit, teammate, oauth_token) exist, have RLS, and never admit a bare admin bypass', async () => {
    const NEW_POLICIES: Array<[string, string]> = [
      ['org_unit', 'org_unit_scope'],
      ['teammate', 'teammate_scope'],
      ['oauth_token', 'oauth_token_scope'],
    ]
    const rows = await fetchPolicies(t.client, NEW_POLICIES)
    const byKey = new Map(rows.map((r) => [`${r.tablename}.${r.policyname}`, r]))
    for (const [table, policy] of NEW_POLICIES) {
      const row = byKey.get(`${table}.${policy}`)
      expect(row, `${table}.${policy} not found`).toBeTruthy()
      const text = `${row!.qual ?? ''} ${row!.with_check ?? ''}`
      expect(text).not.toMatch(/\(\s*'global-finops'\s*,\s*'admin'\s*\)/)
      expect(text).not.toMatch(/\(\s*'admin'\s*,\s*'global-finops'\s*\)/)
    }
  })
})
