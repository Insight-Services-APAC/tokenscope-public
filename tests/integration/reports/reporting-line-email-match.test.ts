// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import meHandler from '../../../server/api/v1/me/reporting-lines.get'
import regionHandler from '../../../server/api/v1/reports/region/reporting-lines.get'
import type { ReportingLineReport } from '../../../shared/reports/reporting-line'
import { NOT_MATCHED_KEY } from '../../../shared/reports/reporting-line'
import { lineOidSql } from '../../../server/reporting/engine/reporting-line-axis'
import { loadDirectoryRoster, rosterEmailKey, rosterEmailKeySql } from '../../../server/reconciliation/directory-roster'

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitB = ''
const ids: Record<string, string> = {}
const uuid = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`

interface Bill { key: string; email: string; oid: string; region: 'A' | 'B'; usd: number; day?: string }
const ROSTER: Array<[string, string | null, string | null, boolean]> = [
  ['oid-m1', 'mail.one@x.test', 'upn.one@corp.test', false],
  ['oid-u1', null, 'upn.only@corp.test', false],
  ['oid-case', 'case.person@x.test', null, false],
  ['oid-dup1', 'shared@x.test', null, false],
  ['oid-dup2', 'other@x.test', 'shared@x.test', false],
  ['oid-cross1', 'cross@x.test', null, false],
  ['oid-cross2', null, 'cross@x.test', false],
  ['oid-guest', 'guest.person@x.test', null, true],
  ['oid-b1', 'region.b@x.test', null, false],
  ['oid-gm', 'dualhold@x.test', null, false],
  ['oid-gg', 'dualhold@x.test', null, true],
  ['oid-both', 'both@x.test', 'both@x.test', false],
  ['oid-noat', 'noat', null, false],
  ['oid-pad', 'padded@x.test', null, false],
  ['oid-me', 'me@e.test', null, false],
  ['oid-r1', 'my.report@x.test', null, false],
  ['oid-r2', 'amb@x.test', null, false],
  ['oid-r3', null, 'amb@x.test', false],
]
const MANAGER: Record<string, string> = { 'oid-r1': 'oid-me', 'oid-r2': 'oid-me', 'oid-r3': 'oid-me' }
const BILLS: Bill[] = [
  { key: 'mail', email: 'Mail.One@X.test', oid: 'bill:mail', region: 'A', usd: 5 },
  { key: 'upn', email: 'upn.only@corp.test', oid: 'bill:upn', region: 'A', usd: 3 },
  { key: 'case', email: '  CASE.PERSON@x.TEST ', oid: 'bill:case', region: 'A', usd: 11 },
  { key: 'dup', email: 'shared@x.test', oid: 'bill:dup', region: 'A', usd: 7 },
  { key: 'cross', email: 'cross@x.test', oid: 'bill:cross', region: 'A', usd: 13 },
  { key: 'guest', email: 'guest.person@x.test', oid: 'bill:guest', region: 'A', usd: 17 },
  { key: 'none', email: 'nobody@elsewhere.test', oid: 'bill:none', region: 'A', usd: 19 },
  { key: 'prov', email: 'upn.one@corp.test', oid: 'provisional:p1', region: 'A', usd: 23 },
  { key: 'gshare', email: 'dualhold@x.test', oid: 'bill:gshare', region: 'A', usd: 2 },
  { key: 'both', email: 'both@x.test', oid: 'bill:both', region: 'A', usd: 4 },
  { key: 'noat', email: 'noat', oid: 'bill:noat', region: 'A', usd: 6 },
  { key: 'pad', email: '\tPadded@x.test\r\n', oid: 'bill:pad', region: 'A', usd: 8 },
  { key: 'bee', email: 'region.b@x.test', oid: 'bill:bee', region: 'B', usd: 50 },
  { key: 'myrep', email: 'My.Report@x.test', oid: 'bill:myrep', region: 'A', usd: 29, day: '2026-08-02' },
  { key: 'myamb', email: 'amb@x.test', oid: 'bill:myamb', region: 'A', usd: 31, day: '2026-08-02' },
]
const JULY_A = BILLS.filter((b) => b.region === 'A' && b.day === undefined)

const adminA = (): Session =>
  ({ teammateId: ids.adminA!, email: 'adminA@e.test', displayName: 'adminA', role: 'admin', regionId: regionA, orgPath: 'a', issuedAt: new Date().toISOString() }) as unknown as Session

const lineOf = async (key: string): Promise<string> => {
  const rows = [
    ...(await t.db.execute<{ oid: string }>(sql`SELECT ${lineOidSql('tm')} AS oid FROM teammate tm WHERE tm.id = ${ids[key]!}::uuid`)),
  ]
  return rows[0]!.oid
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO region (code, display_name) VALUES ('ea', 'Email A'), ('eb', 'Email B')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='ea'`
  ;[{ id: regionB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='eb'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionA}::uuid, 'a'::ltree, 'a', 'Unit A', 'bu', true), (${regionB}::uuid, 'b'::ltree, 'b', 'Unit B', 'bu', true)`
  ;[{ id: unitA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='a'`
  ;[{ id: unitB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='b'`
  ids.adminA = uuid(1)
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES (${ids.adminA}::uuid, 'oid-adminA', 'adminA@e.test', 'adminA', ${regionA}::uuid, ${unitA}::uuid, 'admin', true)`

  for (const [oid, mail, upn, guest] of ROSTER) {
    await t.client`INSERT INTO directory_roster (oid, mail, upn, display_name, guest, manager_oid)
      VALUES (${oid}, ${mail}, ${upn}, ${oid}, ${guest}, ${MANAGER[oid] ?? null})`
  }
  ids.me = uuid(2)
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES (${ids.me}::uuid, 'oid-me', 'me@e.test', 'me', ${regionA}::uuid, ${unitA}::uuid, 'developer', true)`
  await t.client`INSERT INTO directory_roster_read (singleton, read_at, users) VALUES (true, now(), ${ROSTER.length})`
  await t.client`SELECT rebuild_reporting_lines()`

  let n = 10
  for (const b of BILLS) {
    const region = b.region === 'A' ? regionA : regionB
    const unit = b.region === 'A' ? unitA : unitB
    ids[b.key] = uuid(n++)
    // why(invariant): never signed in, so signed_in_at is explicit NULL; the helper default would stamp now().
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active, provisional, signed_in_at)
      VALUES (${ids[b.key]!}::uuid, ${b.oid}, ${b.email}, ${b.key}, ${region}::uuid, ${unit}::uuid, 'developer', true, ${b.oid.startsWith('provisional:')}, NULL)`
    // why(invariant): a person who never signed in has no device, so no telemetry: the provider lane is the one arm that carries their spend (mig 0181), and a telemetry row as well would count it twice.
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      VALUES (${ids[b.key]!}::uuid, ${b.day ?? '2026-07-02'}::date, 'claude-code', 0, 0, ${b.usd}, 'anthropic-analytics-api')`
    await t.client`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('src-anthropic', 'anthropic', ${ids[b.key]!}::uuid, ${b.key}, ${b.day ?? '2026-07-02'}::date, 'claude-code', 'claude-opus-5', 'tokens', ${b.usd},
              ${region}::uuid, ${unit}::uuid, ${unit}::uuid)`
  }
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('reporting line: email tier for people first seen on a bill', () => {
  it('matches the one directory account whose mail is the email, ignoring case', async () => {
    expect(await lineOf('mail')).toBe('oid-m1')
  })

  it('matches by sign-in name when no mail holds the email', async () => {
    expect(await lineOf('upn')).toBe('oid-u1')
  })

  it('ignores case and surrounding blanks on the email', async () => {
    expect(await lineOf('case')).toBe('oid-case')
  })

  it('a first enrolment (provisional) is matched the same way', async () => {
    expect(await lineOf('prov')).toBe('oid-m1')
  })

  it('an email on two directory accounts, or across one mail and another sign-in name, stays unmatched', async () => {
    expect(await lineOf('dup')).toBe('bill:dup')
    expect(await lineOf('cross')).toBe('bill:cross')
  })

  it('a guest account and an email nobody holds stay unmatched', async () => {
    expect(await lineOf('guest')).toBe('bill:guest')
    expect(await lineOf('none')).toBe('bill:none')
  })

  it('a member sharing an address with a guest still matches the member', async () => {
    expect(await lineOf('gshare')).toBe('oid-gm')
  })

  it('one person holding the address in both mail and sign-in name matches', async () => {
    expect(await lineOf('both')).toBe('oid-both')
  })

  it('an address with no @ never matches, even when a directory row holds the same text', async () => {
    expect(await lineOf('noat')).toBe('bill:noat')
  })

  it('tab and newline padding is ignored', async () => {
    expect(await lineOf('pad')).toBe('oid-pad')
  })

  it('the placement check and the reporting line agree for every bill person', async () => {
    const roster = await loadDirectoryRoster(t.db)
    expect(roster).not.toBeNull()
    for (const b of BILLS) {
      const placed = roster!.byEmail(b.email)?.oid ?? null
      expect(await lineOf(b.key), b.key).toBe(placed ?? b.oid)
    }
  })

  it('the in-memory key and the SQL key normalise every input the same way, including blanks neither strips', async () => {
    const inputs = [' a@x.test ', '\tA@X.test\r\n', '\u00a0nbsp@x.test\u00a0', '\u2003em@x.test', 'noat', '  ']
    for (const raw of inputs) {
      const rows = [...(await t.db.execute<{ k: string }>(sql`SELECT ${sql.raw(rosterEmailKeySql('v.e'))} AS k FROM (SELECT ${raw}::text AS e) v`))]
      const k = rows[0]!.k
      const sqlKey = k && k.includes('@') ? k : null
      expect(sqlKey, JSON.stringify(raw)).toBe(rosterEmailKey(raw))
    }
  })

  it('through the real route, matched people sit under their directory account and only the rest are not yet matched; the other region is neither counted nor named', async () => {
    const r = (await (regionHandler as unknown as (e: unknown) => Promise<unknown>)(
      routeEvent({ method: 'GET', session: adminA(), query: { month: '2026-07', region: regionA }, params: {} }),
    )) as ReportingLineReport
    const byKey = new Map(r.rows.map((x) => [x.key, x.usd]))
    expect(byKey.get('oid-m1')).toBe(5 + 23)
    expect(byKey.get('oid-u1')).toBe(3)
    expect(byKey.get('oid-case')).toBe(11)
    expect(byKey.get(NOT_MATCHED_KEY)).toBe(7 + 13 + 17 + 19 + 6)
    expect(byKey.get('oid-gm')).toBe(2)
    expect(byKey.get('oid-both')).toBe(4)
    expect(byKey.get('oid-pad')).toBe(8)
    expect(byKey.has('oid-b1')).toBe(false)
    expect(JSON.stringify(r)).not.toContain('oid-b1')
    expect(r.headlineUsd).toBe(JULY_A.reduce((a, b) => a + b.usd, 0))
  })

  it('My usage: a billing-only report of the caller shows up by email; an address two reports hold does not', async () => {
    const me = (await (meHandler as unknown as (e: unknown) => Promise<unknown>)(
      routeEvent({
        method: 'GET',
        session: { teammateId: ids.me!, email: 'me@e.test', displayName: 'me', role: 'developer', regionId: regionA, orgPath: 'a', issuedAt: new Date().toISOString() } as unknown as Session,
        query: { month: '2026-08' },
        params: {},
      }),
    )) as { hasReports: boolean; report: ReportingLineReport }
    expect(me.hasReports).toBe(true)
    expect(me.report.headlineUsd).toBe(29)
    expect(me.report.rows.find((x) => x.key === 'oid-r1')?.usd).toBe(29)
  })
})
