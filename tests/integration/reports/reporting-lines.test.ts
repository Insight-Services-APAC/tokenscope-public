// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { grantReportAccess } from '../helpers/report-access'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import regionHandler from '../../../server/api/v1/reports/region/reporting-lines.get'
import ccHandler from '../../../server/api/v1/reports/cost-centres/[ccId]/reporting-lines.get'
import regionIndexHandler from '../../../server/api/v1/reports/region/index.get'
import meHandler from '../../../server/api/v1/me/reporting-lines.get'
import type { ReportingLineReport } from '../../../shared/reports/reporting-line'
import {
  GUEST_ACCOUNTS_KEY,
  GUEST_ACCOUNTS_LABEL,
  NOT_IN_DIRECTORY_KEY,
  NOT_IN_DIRECTORY_LABEL,
  NOT_MATCHED_KEY,
  NOT_MATCHED_LABEL,
  NOT_TIED_KEY,
  NO_JOB_FUNCTION_KEY,
  OUTSIDE_SCOPE_KEY,
  OUTSIDE_SCOPE_LABEL,
} from '../../../shared/reports/reporting-line'
import { fetchReportingLines } from '../../../server/reporting/engine/reporting-line-axis'
import { sql } from 'drizzle-orm'
import { resolveReportWindow } from '../../../server/reporting/params'

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitB = ''
const ids: Record<string, string> = {}

const session = (key: string, role: string, regionId: string): Session =>
  ({ teammateId: ids[key]!, email: `${key}@l.test`, displayName: key, role, regionId, orgPath: regionId === regionB ? 'b' : 'a', issuedAt: new Date().toISOString() }) as unknown as Session

const adminA = () => session('adminA', 'admin', regionA)
const adminB = () => session('adminB', 'admin', regionB)
const platform = () => session('platform', 'platform-admin', regionA)
const mgrASess = () => session('mgrA', 'developer', regionA)
const e3Sess = () => session('e3', 'developer', regionA)

const run = async (h: (e: never) => unknown, s: Session, query: Record<string, string>, params: Record<string, string> = {}) =>
  (await (h as (e: unknown) => Promise<unknown>)(routeEvent({ method: 'GET', session: s, query, params }))) as ReportingLineReport

const JULY = { month: '2026-07' }
const sum = (r: ReportingLineReport) => r.rows.reduce((a, x) => a + x.usd, 0)

interface P { key: string; name: string; region: 'A' | 'B'; manager: string | null; title: string | null; usd: number; inRoster?: boolean; guest?: boolean; provisional?: boolean; billOid?: boolean }
const PEOPLE: P[] = [
  { key: 'ceo', name: 'Cee Eo', region: 'A', manager: null, title: 'Exec', usd: 1 },
  { key: 'mgrA', name: 'Manager Ay', region: 'A', manager: 'ceo', title: 'Eng', usd: 2 },
  { key: 'e1', name: 'Emp One', region: 'A', manager: 'mgrA', title: 'Eng', usd: 10 },
  { key: 'e2', name: 'Emp Two', region: 'A', manager: 'mgrA', title: 'Eng', usd: 20 },
  { key: 'mgrB', name: 'Manager Bee', region: 'A', manager: 'ceo', title: 'Sales', usd: 5 },
  { key: 'e3', name: 'Emp Three', region: 'A', manager: 'mgrB', title: 'Sales', usd: 30 },
  { key: 'c1', name: 'Loop One', region: 'A', manager: 'c2', title: null, usd: 3 },
  { key: 'c2', name: 'Loop Two', region: 'A', manager: 'c1', title: '  ', usd: 3 },
  { key: 'c3', name: 'Under Loop', region: 'A', manager: 'c1', title: null, usd: 6 },
  { key: 'ghost', name: 'Left Company', region: 'A', manager: null, title: 'Eng', usd: 7, inRoster: false },
  { key: 'bx', name: 'Other Region Person', region: 'B', manager: 'ceo', title: 'Eng', usd: 100 },
  { key: 'guestA', name: 'Guest Ay', region: 'A', manager: null, title: null, usd: 4, guest: true },
  { key: 'guestB', name: 'Guest Bee', region: 'B', manager: null, title: null, usd: 40, guest: true },
  { key: 'prov', name: 'Prov', region: 'A', manager: null, title: null, usd: 8, inRoster: false, provisional: true },
  { key: 'billm', name: 'Billm', region: 'A', manager: null, title: null, usd: 6, inRoster: false, billOid: true },
  { key: 'billp', name: 'Billp', region: 'A', manager: null, title: null, usd: 9, inRoster: false, billOid: true },
  { key: 'billg', name: 'Billg', region: 'B', manager: null, title: null, usd: 3, inRoster: false, billOid: true },
]

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO region (code, display_name) VALUES ('la', 'Lines A'), ('lb', 'Lines B')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='la'`
  ;[{ id: regionB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='lb'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionA}::uuid, 'a'::ltree, 'a', 'Unit A', 'bu', true), (${regionB}::uuid, 'b'::ltree, 'b', 'Unit B', 'bu', true)`
  ;[{ id: unitA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='a'`
  ;[{ id: unitB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='b'`

  const mk = async (key: string, role: string | null, region: string, unit: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
      VALUES (${'oid-' + key}, ${key + '@l.test'}, ${key}, ${region}::uuid, ${unit}::uuid, ${role ?? 'developer'}, true)`
    ;[{ id: ids[key] }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${key + '@l.test'}`
  }
  await mk('adminA', 'admin', regionA, unitA)
  await mk('adminB', 'admin', regionB, unitB)
  await mk('platform', 'platform-admin', regionA, unitA)
  await grantReportAccess(t.client, ids.platform!)

  for (const p of PEOPLE) {
    const region = p.region === 'A' ? regionA : regionB
    const unit = p.region === 'A' ? unitA : unitB
    await mk(p.key, null, region, unit)
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${ids[p.key]!}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [{ inst }] = await t.client<{ inst: string }[]>`SELECT instance_id::text AS inst FROM instance_attestation WHERE teammate_id=${ids[p.key]!}::uuid`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${ids[p.key]!}::uuid, ${region}::uuid, ${unit}::uuid, ${unit}::uuid, NULL::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${p.usd}, 'tier-1', 'estimated', '2026-07-02T00:00:00Z'::timestamptz, ${'conv-' + p.key})`
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      VALUES (${ids[p.key]!}::uuid, '2026-07-02'::date, 'claude-code', 0, 0, ${p.usd}, 'anthropic-analytics-api')`
    await t.client`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('src-anthropic', 'anthropic', ${ids[p.key]!}::uuid, ${p.key}, '2026-07-02'::date, 'claude-code', 'claude-opus-5', 'tokens', ${p.usd},
              ${region}::uuid, ${unit}::uuid, ${unit}::uuid)`
    if (p.inRoster !== false) {
      await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid, job_title, department, guest)
        VALUES (${'oid-' + p.key}, ${p.name}, ${p.manager ? 'oid-' + p.manager : null}, ${p.title}, ${'Dept ' + p.key}, ${p.guest === true})`
    }
    if (p.provisional) await t.client`UPDATE teammate SET provisional = true WHERE id = ${ids[p.key]!}::uuid`
    if (p.billOid) await t.client`UPDATE teammate SET entra_oid = ${'bill:' + p.key} WHERE id = ${ids[p.key]!}::uuid`
  }
  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${ids.e1!}::uuid, '2026-07-02'::date, 'claude-code', 0, 0, 50, 'exempt-src', true)`
  await t.client`INSERT INTO provider_usage_fact
      (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('src-anthropic', 'anthropic', NULL, 'nobody@l.test', '2026-07-02'::date, 'claude-code', 'claude-opus-5', 'tokens', 4,
            ${regionA}::uuid, ${unitA}::uuid, ${unitA}::uuid)`
  await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid, job_title, department)
    VALUES ('oid-mapped', 'Mapped Person', NULL, 'Ops', 'Dept mapped')`
  await t.client`INSERT INTO m365_person_map (ms_user_id, teammate_id) VALUES ('oid-mapped', ${ids.billm!}::uuid)`
  await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid, job_title, department, guest)
    VALUES ('oid-mapguest', 'Mapped Guest', NULL, NULL, 'Dept g', true)`
  await t.client`INSERT INTO m365_person_map (ms_user_id, teammate_id) VALUES ('oid-mapguest', ${ids.billg!}::uuid)`
  await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid, job_title, department, guest)
    VALUES ('oid-billm-guest', 'Billm Guest', NULL, NULL, 'Dept g', true)`
  await t.client`INSERT INTO m365_person_map (ms_user_id, teammate_id, mapped_at) VALUES ('oid-billm-guest', ${ids.billm!}::uuid, '2026-01-01T00:00:00Z')`
  await t.client`SELECT rebuild_reporting_lines()`
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

const REGION_A_TOTAL = PEOPLE.filter((p) => p.region === 'A').reduce((a, p) => a + p.usd, 0)
const REGION_B_TOTAL = PEOPLE.filter((p) => p.region === 'B').reduce((a, p) => a + p.usd, 0)

describe('rebuild_reporting_lines', () => {
  it('derives one line per roster person, a closure with depth 0 for self, and breaks a loop at its members', async () => {
    const lines = await t.client<{ oid: string; parent_oid: string | null }[]>`SELECT oid, parent_oid FROM reporting_line`
    expect(lines).toHaveLength(11)
    const byOid = new Map(lines.map((l) => [l.oid, l.parent_oid]))
    expect(byOid.get('oid-e1')).toBe('oid-mgrA')
    expect(byOid.get('oid-c1')).toBeNull()
    expect(byOid.get('oid-c2')).toBeNull()
    expect(byOid.get('oid-c3')).toBe('oid-c1')
    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM reporting_line_chain WHERE ancestor_oid = descendant_oid AND depth = 0`
    expect(Number(n)).toBe(11)
    const chain = await t.client<{ depth: number }[]>`SELECT depth FROM reporting_line_chain WHERE ancestor_oid='oid-ceo' AND descendant_oid='oid-e3'`
    expect(chain[0]!.depth).toBe(2)
  })

  it('treats a manager outside the roster, a guest and a self-manager as no parent, and trims a blank job function to none', async () => {
    await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid, guest) VALUES ('oid-guest', 'Guest Person', NULL, true)`
    await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid) VALUES ('oid-orph', 'Orphan', 'oid-guest'), ('oid-self', 'Self Manager', 'oid-self')`
    await t.client`SELECT rebuild_reporting_lines()`
    const rows = await t.client<{ oid: string; parent_oid: string | null; job_function: string | null }[]>`SELECT oid, parent_oid, job_function FROM reporting_line`
    const by = new Map(rows.map((r) => [r.oid, r]))
    expect(by.has('oid-guest')).toBe(false)
    expect(by.get('oid-orph')!.parent_oid).toBeNull()
    expect(by.get('oid-self')!.parent_oid).toBeNull()
    expect(by.get('oid-c2')!.job_function).toBeNull()
    await t.client`DELETE FROM directory_roster WHERE oid IN ('oid-guest', 'oid-orph', 'oid-self')`
    await t.client`SELECT rebuild_reporting_lines()`
  })
})

describe('region report, usage lens', () => {
  it('top of chart: each chain whole, the loop members and Not in today’s directory, adding up to the report total', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get('oid-ceo')).toBe(68)
    expect(byKey.get('oid-c1')).toBe(9)
    expect(byKey.get('oid-c2')).toBe(3)
    expect(byKey.get(NOT_IN_DIRECTORY_KEY)).toBe(7)
    expect(byKey.has(OUTSIDE_SCOPE_KEY)).toBe(false)
    expect(r.rows.find((x) => x.key === NOT_IN_DIRECTORY_KEY)!.label).toBe(NOT_IN_DIRECTORY_LABEL)
    expect(byKey.has(NOT_TIED_KEY)).toBe(false)
    expect(r.headlineUsd).toBe(REGION_A_TOTAL)
    expect(sum(r) + (r.people.restUsd ?? 0)).toBeCloseTo(r.headlineUsd, 6)
    expect(r.directory.read).toBe(true)
  })

  it('another region’s person under the same manager is not counted, named or ranked', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA })
    expect(JSON.stringify(r)).not.toContain('Other Region Person')
    const drill = await run(regionHandler, adminA(), { ...JULY, region: regionA, parent: 'oid-ceo' })
    expect(drill.rows.reduce((a, x) => a + x.usd, 0)).toBe(68)
  })

  it('drills one level: the manager’s reports with their chains, plus the manager’s own spend, with a trail', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA, parent: 'oid-ceo' })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get('oid-mgrA')).toBe(32)
    expect(byKey.get('oid-mgrB')).toBe(35)
    expect(byKey.get('__own:oid-ceo')).toBe(1)
    expect(r.trail.map((p) => p.oid)).toEqual(['oid-ceo'])
    expect(r.parent?.oid).toBe('oid-ceo')
    const leaf = r.rows.find((x) => x.key === 'oid-mgrA')!
    expect(leaf.dims?.has_reports).toBe('true')
  })

  it('an unknown manager answers 404', async () => {
    await expect(run(regionHandler, adminA(), { ...JULY, region: regionA, parent: 'oid-nobody' })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('job function: one row per function, No job function carries only blanks, people not in the directory have their own row', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA, axis: 'job-function' })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get('jf:Eng')).toBe(32)
    expect(byKey.get('jf:Sales')).toBe(35)
    expect(byKey.get('jf:Exec')).toBe(1)
    expect(byKey.get(NO_JOB_FUNCTION_KEY)).toBe(12)
    expect(byKey.get(NOT_IN_DIRECTORY_KEY)).toBe(7)
    expect(sum(r) + (r.people.restUsd ?? 0)).toBeCloseTo(REGION_A_TOTAL, 6)
    expect(r.headlineUsd).toBe(REGION_A_TOTAL)
  })

  it('a second region’s admin starts on their own region, with nobody from another in it, and can open the other', async () => {
    const own = await run(regionHandler, adminB(), { ...JULY, region: regionB })
    expect(own.headlineUsd).toBe(REGION_B_TOTAL)
    expect(JSON.stringify(own)).not.toContain('Cee Eo')
    expect(own.rows.find((x) => x.key === 'oid-bx')!.usd).toBe(100)
    await expect(run(regionHandler, adminB(), { ...JULY, region: regionB, parent: 'oid-ceo' })).rejects.toMatchObject({ statusCode: 404 })
    const other = await run(regionHandler, adminB(), { ...JULY, region: regionA })
    expect(other.headlineUsd).toBe(REGION_A_TOTAL)
  })

  it('all regions adds the other region and still adds up', async () => {
    const r = await run(regionHandler, platform(), { ...JULY, region: 'all' })
    expect(r.headlineUsd).toBe(REGION_A_TOTAL + REGION_B_TOTAL)
    expect(r.rows.find((x) => x.key === 'oid-ceo')!.usd).toBe(168)
  })

  it('all regions opens for a region admin and is refused to a developer without the whole-company grant, in both lenses', async () => {
    expect((await run(regionHandler, adminA(), { ...JULY, region: 'all' })).headlineUsd).toBe(REGION_A_TOTAL + REGION_B_TOTAL)
    await expect(run(regionHandler, mgrASess(), { ...JULY, region: 'all' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(run(regionHandler, mgrASess(), { ...JULY, region: 'all', lane: 'chargeback' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(run(regionHandler, mgrASess(), { ...JULY, region: 'all', axis: 'job-function' })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('all regions names the other region’s people to the whole-company reader, and only them', async () => {
    const r = await run(regionHandler, platform(), { ...JULY, region: 'all', parent: 'oid-ceo' })
    expect(r.rows.some((x) => x.key === 'oid-bx')).toBe(true)
    const own = await run(regionHandler, platform(), { ...JULY, region: 'all' })
    expect(own.rows.find((x) => x.key === 'oid-ceo')!.usd).toBe(168)
  })
})

describe('the rows that are not a person, each with its own reason', () => {
  const window = () => resolveReportWindow({ month: '2026-07' })
  const usd = (...pairs: Array<[string, number]>) =>
    sql.join(pairs.map(([tid, n]) => sql`SELECT ${tid}::uuid AS tid, ${n}::numeric AS usd, TRUE AS priced, 0 AS unpriced`), sql` UNION ALL `)
  const visibleIn = (region: string) =>
    sql`SELECT vt.entra_oid AS oid FROM teammate vt WHERE vt.region_id = ${region}::uuid`
  let strayB = ''

  beforeAll(async () => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
      VALUES ('oid-strayB', 'strayB@l.test', 'strayB', ${regionB}::uuid, ${unitB}::uuid, 'developer', true)`
    ;[{ id: strayB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='strayB@l.test'`
    await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid) VALUES ('oid-strayB', 'Stray Bee', NULL)`
    await t.client`SELECT rebuild_reporting_lines()`
  })
  afterAll(async () => {
    await t.client`DELETE FROM directory_roster WHERE oid = 'oid-strayB'`
    await t.client`SELECT rebuild_reporting_lines()`
    await t.client`DELETE FROM teammate WHERE email='strayB@l.test'`
  })

  it('through the real route: guests, not-yet-matched identities and people missing from the directory are three rows, each with its own sum', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get(GUEST_ACCOUNTS_KEY)).toBe(4)
    expect(byKey.get(NOT_MATCHED_KEY)).toBe(17)
    expect(byKey.get(NOT_IN_DIRECTORY_KEY)).toBe(7)
    expect(r.rows.find((x) => x.key === GUEST_ACCOUNTS_KEY)!.label).toBe(GUEST_ACCOUNTS_LABEL)
    expect(r.rows.find((x) => x.key === NOT_MATCHED_KEY)!.label).toBe(NOT_MATCHED_LABEL)
    expect(JSON.stringify(r)).not.toContain('Guest Ay')
    const [{ total }] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(u.cost_usd), 0)::text AS total FROM v_usage_rollup_current u
       JOIN teammate x ON x.id = u.teammate_id WHERE x.region_id = ${regionA}::uuid AND u.day >= '2026-07-01'::date AND u.day < '2026-08-01'::date`
    expect(Number(total)).toBe(REGION_A_TOTAL)
    expect(r.headlineUsd).toBe(Number(total))
    expect(sum(r) + (r.people.restUsd ?? 0)).toBeCloseTo(Number(total), 6)
  })

  it('through the real route, a billing-created person mapped to a directory account sits under that account’s chain; an unmapped one stays not yet matched', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    // why(invariant): billm is also mapped, earlier, to a guest account; the account with a reporting line wins.
    expect(byKey.get('oid-mapped')).toBe(6)
    expect(byKey.get(NOT_MATCHED_KEY)).toBe(17)
    const jf = await run(regionHandler, adminA(), { ...JULY, region: regionA, axis: 'job-function' })
    expect(new Map(jf.rows.map((x) => [x.key, x.usd])).get('jf:Ops')).toBe(6)
    expect(jf.headlineUsd).toBe(REGION_A_TOTAL)
  })

  it('a changed setting is never answered from the response cache, on this or any replica', async () => {
    const prior = process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    try {
      const before = await run(regionHandler, adminA(), { ...JULY, region: regionA, axis: 'job-function' })
      expect(before.rows.some((x) => x.key === 'jf:Eng')).toBe(true)
      await t.client`UPDATE reporting_line_setting SET job_function_field = 'department', updated_at = now() WHERE singleton`
      await t.client`SELECT rebuild_reporting_lines()`
      const after = await run(regionHandler, adminA(), { ...JULY, region: regionA, axis: 'job-function' })
      expect(after.rows.some((x) => x.key === 'jf:Eng')).toBe(false)
      expect(after.rows.some((x) => x.key === 'jf:Dept e1')).toBe(true)
    } finally {
      if (prior === undefined) delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      else process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = prior
      await t.client`UPDATE reporting_line_setting SET job_function_field = 'job_title', updated_at = now() WHERE singleton`
      await t.client`SELECT rebuild_reporting_lines()`
    }
  })

  it('through the real route, the second region sees its own guest only and never the first region’s', async () => {
    const r = await run(regionHandler, adminB(), { ...JULY, region: regionB })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    // why(invariant): a billing-created account mapped to a guest directory account counts as a guest (40 + 3), never as not yet matched.
    expect(byKey.get(GUEST_ACCOUNTS_KEY)).toBe(43)
    expect(byKey.has(NOT_MATCHED_KEY)).toBe(false)
    expect(byKey.has(NOT_IN_DIRECTORY_KEY)).toBe(false)
    expect(r.headlineUsd).toBe(REGION_B_TOTAL)
    expect(sum(r) + (r.people.restUsd ?? 0)).toBeCloseTo(REGION_B_TOTAL, 6)
  })

  it('in the billed lens the real route carries the same three reasons and adds up to the headline', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA, lane: 'chargeback' })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get(GUEST_ACCOUNTS_KEY)).toBe(4)
    expect(byKey.get(NOT_MATCHED_KEY)).toBe(17)
    expect(r.headlineUsd).toBe(REGION_A_TOTAL)
  })

  it('a person whose whole chain is outside the report is "Chain outside this report", never a named stranger, and the rows still add up', async () => {
    const r = await fetchReportingLines(t.db as never, {
      axis: 'manager',
      lens: 'usage',
      source: usd([ids.e1!, 5], [strayB, 11]),
      range: window(),
      visiblePeople: visibleIn(regionA),
    })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get(OUTSIDE_SCOPE_KEY)).toBe(11)
    expect(r.rows.find((x) => x.key === OUTSIDE_SCOPE_KEY)!.label).toBe(OUTSIDE_SCOPE_LABEL)
    expect(byKey.get('oid-ceo')).toBe(5)
    expect(byKey.has(NOT_IN_DIRECTORY_KEY)).toBe(false)
    expect(JSON.stringify(r)).not.toContain('Stray Bee')
    expect(sum(r)).toBeCloseTo(r.headlineUsd, 6)
    expect(r.headlineUsd).toBe(16)
  })

  it('the second region sees the mirror image: region A’s person is outside its chain, its own person is named', async () => {
    const r = await fetchReportingLines(t.db as never, {
      axis: 'manager',
      lens: 'usage',
      source: usd([ids.e1!, 5], [strayB, 11]),
      range: window(),
      visiblePeople: visibleIn(regionB),
    })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get(OUTSIDE_SCOPE_KEY)).toBe(5)
    expect(byKey.get('oid-strayB')).toBe(11)
    expect(JSON.stringify(r)).not.toContain('Cee Eo')
    expect(sum(r)).toBeCloseTo(r.headlineUsd, 6)
  })

  it('a person missing from the directory and a person outside the scope are separate rows with separate sums', async () => {
    const r = await fetchReportingLines(t.db as never, {
      axis: 'manager',
      lens: 'usage',
      source: usd([ids.e1!, 5], [strayB, 11], [ids.ghost!, 7]),
      range: window(),
      visiblePeople: visibleIn(regionA),
    })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get(NOT_IN_DIRECTORY_KEY)).toBe(7)
    expect(byKey.get(OUTSIDE_SCOPE_KEY)).toBe(11)
    expect(sum(r)).toBeCloseTo(r.headlineUsd, 6)
  })

  it('a reason that holds no spend has no row', async () => {
    const r = await fetchReportingLines(t.db as never, {
      axis: 'manager',
      lens: 'usage',
      source: usd([ids.e1!, 5]),
      range: window(),
      visiblePeople: visibleIn(regionA),
    })
    expect(r.rows.map((x) => x.key)).toEqual(['oid-ceo'])
  })

  it('job function: no job function and not in the directory are two rows', async () => {
    const r = await fetchReportingLines(t.db as never, {
      axis: 'job-function',
      lens: 'usage',
      source: usd([ids.c1!, 3], [ids.ghost!, 7], [ids.e1!, 10]),
      range: window(),
    })
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get(NO_JOB_FUNCTION_KEY)).toBe(3)
    expect(byKey.get(NOT_IN_DIRECTORY_KEY)).toBe(7)
    expect(byKey.get('jf:Eng')).toBe(10)
    expect(byKey.has(OUTSIDE_SCOPE_KEY)).toBe(false)
    expect(sum(r)).toBeCloseTo(r.headlineUsd, 6)
  })
})

describe('region report, billed lens', () => {
  const regionHeadline = async (query: Record<string, string>) =>
    ((await (regionIndexHandler as unknown as (e: unknown) => Promise<unknown>)(
      routeEvent({ method: 'GET', session: adminA(), query }),
    )) as { kpis: { chargeableUsd: number } }).kpis.chargeableUsd

  it('the groups plus Not tied to a person equal the Region report’s own chargeable headline', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA, lane: 'chargeback' })
    const headline = await regionHeadline({ ...JULY, region: regionA })
    expect(headline).toBe(REGION_A_TOTAL)
    expect(r.headlineUsd).toBe(headline)
    expect(sum(r) + (r.people.restUsd ?? 0)).toBeCloseTo(headline, 6)
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get(NOT_TIED_KEY)).toBe(0)
    expect(byKey.get('oid-ceo')).toBe(68)
    expect(r.measure).toBe('billed')
    expect(r.billedLane?.availability).toBe('present')
  })

  it('a month holding only exempt and Copilot-lane bill rows is "no data yet", not "none in scope"', async () => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ids.e1!}::uuid, '2026-09-02'::date, 'claude-code', 0, 0, 9, 'exempt-src', true),
             (${ids.e1!}::uuid, '2026-09-03'::date, 'copilot-cli', 0, 0, 9, 'cli-src', false)`
    try {
      const r = await run(regionHandler, adminA(), { month: '2026-09', region: regionA, lane: 'chargeback' })
      expect(r.billedLane?.availability).toBe('no-data-yet')
    } finally {
      await t.client`DELETE FROM actual_spend WHERE date >= '2026-09-01'::date AND date < '2026-10-01'::date`
    }
  })

  it('a drilled level carries no Not tied row: it belongs to the top of the chart', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA, lane: 'chargeback', parent: 'oid-ceo' })
    expect(r.rows.some((x) => x.key === NOT_TIED_KEY)).toBe(false)
  })

  it('job function in the billed lens adds up to the same headline', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA, lane: 'chargeback', axis: 'job-function' })
    expect(r.headlineUsd).toBe(await regionHeadline({ ...JULY, region: regionA }))
  })
})

describe('billed lens, pooled Copilot chargeback', () => {
  const priorFlag = process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
  beforeAll(async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    const [ent] = await t.client<{ id: string }[]>`
      INSERT INTO provider_enterprise (provider, external_id, display_name)
      VALUES ('github', 'lines-ent', 'Lines Ent') RETURNING id::text AS id`
    for (const [code, unit, license, overage] of [
      ['lines-org-a', unitA, 200, 100],
      ['lines-org-b', unitB, 30, 0],
    ] as const) {
      const [po] = await t.client<{ id: string }[]>`
        INSERT INTO provider_org (provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
        VALUES ('github', ${code}, ${code}, ${ent!.id}::uuid, ${unit}::uuid) RETURNING id::text AS id`
      await t.client`
        INSERT INTO copilot_pool_bill
          (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
           license_net_usd, overage_net_usd, unclassified_net_usd, included_allowance_usd, usage_gross_usd)
        VALUES ('2026-07-01'::date, ${ent!.id}::uuid, ${po!.id}::uuid, ${unit}::uuid, 5, ${license}, ${overage}, 55, 0, 0)`
    }
  })
  afterAll(() => {
    if (priorFlag === undefined) delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    else process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = priorFlag
  })

  const notTied = (r: ReportingLineReport) => new Map(r.rows.map((x) => [x.key, x.usd])).get(NOT_TIED_KEY)

  it('the Business Unit card shows only its own unit’s pooled share (license plus usage, never unclassified) in the Not tied row', async () => {
    const a = await run(ccHandler, platform(), { ...JULY, lane: 'chargeback' }, { ccId: unitA })
    expect(notTied(a)).toBe(300)
    const b = await run(ccHandler, platform(), { ...JULY, lane: 'chargeback' }, { ccId: unitB })
    expect(notTied(b)).toBe(30)
  })

  it('the Region card shows only its own region’s pooled share', async () => {
    const a = await run(regionHandler, adminA(), { ...JULY, region: regionA, lane: 'chargeback' })
    expect(notTied(a)).toBe(300)
    const b = await run(regionHandler, adminB(), { ...JULY, region: regionB, lane: 'chargeback' })
    expect(notTied(b)).toBe(30)
  })
})

describe('reporting lines of a loop and of a deep chain', () => {
  it('a person under a loop member keeps their manager, and appears in that manager’s chain', async () => {
    const r = await run(regionHandler, adminA(), { ...JULY, region: regionA, parent: 'oid-c1' })
    expect(new Map(r.rows.map((x) => [x.key, x.usd])).get('oid-c3')).toBe(6)
    const chain = await t.client<{ depth: number }[]>`SELECT depth FROM reporting_line_chain WHERE ancestor_oid='oid-c1' AND descendant_oid='oid-c3'`
    expect(chain[0]!.depth).toBe(1)
  })

  it('a chain deeper than any fixed cap is kept whole: the top ancestor reaches the bottom', async () => {
    await t.client`INSERT INTO directory_roster (oid, display_name, manager_oid)
      SELECT 'oid-deep-' || i, 'Deep ' || i, CASE WHEN i = 0 THEN NULL ELSE 'oid-deep-' || (i - 1) END FROM generate_series(0, 129) AS i`
    await t.client`SELECT rebuild_reporting_lines()`
    const [top] = await t.client<{ depth: number }[]>`SELECT depth FROM reporting_line_chain WHERE ancestor_oid='oid-deep-0' AND descendant_oid='oid-deep-129'`
    expect(top?.depth).toBe(129)
    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM reporting_line_chain WHERE descendant_oid='oid-deep-129'`
    expect(Number(n)).toBe(130)
    await t.client`DELETE FROM directory_roster WHERE oid LIKE 'oid-deep-%'`
    await t.client`SELECT rebuild_reporting_lines()`
  })
})

describe('paging', () => {
  it('limit and cursor walk the named groups; the specials ride the first page only', async () => {
    const first = await run(regionHandler, adminA(), { ...JULY, region: regionA, axis: 'job-function', limit: '2' })
    expect(first.rows.filter((x) => x.key.startsWith('jf:'))).toHaveLength(2)
    expect(first.people.nextCursor).toEqual(expect.any(String))
    const next = await run(regionHandler, adminA(), { ...JULY, region: regionA, axis: 'job-function', limit: '2', after: first.people.nextCursor! })
    expect(next.rows.some((x) => x.key === NO_JOB_FUNCTION_KEY)).toBe(false)
  })
})

describe('Business Unit report', () => {
  it('groups the unit’s own spend by manager and adds up to the unit’s total', async () => {
    const r = await run(ccHandler, platform(), JULY, { ccId: unitA })
    expect(r.headlineUsd).toBe(REGION_A_TOTAL)
    expect(r.rows.find((x) => x.key === 'oid-ceo')!.usd).toBe(68)
  })

  it('the billed lens groups the unit’s chargeable bill, with a Not tied row, and adds up to its charged figure', async () => {
    const r = await run(ccHandler, platform(), { ...JULY, lane: 'chargeback' }, { ccId: unitA })
    expect(r.measure).toBe('billed')
    expect(r.headlineUsd).toBe(REGION_A_TOTAL)
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get('oid-ceo')).toBe(68)
    expect(byKey.get(NOT_TIED_KEY)).toBe(0)
    expect(sum(r) + (r.people.restUsd ?? 0)).toBeCloseTo(REGION_A_TOTAL, 6)
  })

  it('opens for a region admin of another region, as the unit’s own report does', async () => {
    expect((await run(ccHandler, adminB(), JULY, { ccId: unitA })).headlineUsd).toBe(REGION_A_TOTAL)
  })

  it('a Business Unit that does not exist, or is not the caller’s, answers 403 (no existence oracle)', async () => {
    await expect(run(ccHandler, e3Sess(), JULY, { ccId: unitA })).rejects.toMatchObject({ statusCode: 403 })
    await expect(run(ccHandler, platform(), JULY, { ccId: '9a1e0000-0000-4000-8000-0000000000ff' })).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('my own chain', () => {
  it('a manager with no report access sees only their own chain, and nobody above them', async () => {
    const r = (await run(meHandler, mgrASess(), JULY)) as unknown as { hasReports: boolean; report: ReportingLineReport }
    expect(r.hasReports).toBe(true)
    expect(r.report.headlineUsd).toBe(32)
    const keys = r.report.rows.map((x) => x.key)
    expect(keys).toContain('oid-e1')
    expect(keys).toContain('oid-e2')
    expect(JSON.stringify(r)).not.toContain('Cee Eo')
    expect(r.report.trail.map((p) => p.oid)).toEqual(['oid-mgrA'])
  })

  it('a manager asking for a parent above or beside them gets 404', async () => {
    await expect(run(meHandler, mgrASess(), { ...JULY, parent: 'oid-ceo' })).rejects.toMatchObject({ statusCode: 404 })
    await expect(run(meHandler, mgrASess(), { ...JULY, parent: 'oid-mgrB' })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('a person with no reports has nothing to show', async () => {
    const r = (await run(meHandler, e3Sess(), JULY)) as unknown as { hasReports: boolean }
    expect(r.hasReports).toBe(false)
  })
})
