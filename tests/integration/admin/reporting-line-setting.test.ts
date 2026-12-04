// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import getHandler from '../../../server/api/v1/admin/reporting-lines/setting.get'
import putHandler from '../../../server/api/v1/admin/reporting-lines/setting.put'
import { memoizedScan, resetReportCache } from '../../../server/reporting/report-cache'

let t: TestDb
let regionId = ''
const ids: Record<string, string> = {}

const sess = (key: string, role: string): Session =>
  ({ teammateId: ids[key]!, email: `${key}@s.test`, displayName: key, role, regionId, orgPath: 'a', issuedAt: new Date().toISOString() }) as unknown as Session
const call = async (h: unknown, s: Session, body?: unknown) =>
  await (h as (e: unknown) => Promise<Record<string, unknown>>)(routeEvent({ method: body ? 'PUT' : 'GET', session: s, body }))

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO region (code, display_name) VALUES ('rs', 'Setting Region')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='rs'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'a'::ltree, 'a', 'A', 'bu', true)`
  const [{ id: unit }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='a'`
  for (const [key, role] of [['plat', 'platform-admin'], ['reg', 'admin'], ['dev', 'developer']] as const) {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
      VALUES (${'oid-' + key}, ${key + '@s.test'}, ${key}, ${regionId}::uuid, ${unit}::uuid, ${role}, true)`
    ;[{ id: ids[key] }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${key + '@s.test'}`
  }
  await t.client`INSERT INTO directory_roster (oid, display_name, job_title, department) VALUES ('o1', 'One', 'Engineer', 'Platform')`
  await t.client`SELECT rebuild_reporting_lines()`
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('reporting-line setting', () => {
  it('a region admin can read it; a developer cannot', async () => {
    const r = await call(getHandler, sess('reg', 'admin'))
    expect(r.jobFunctionField).toBe('job_title')
    await expect(call(getHandler, sess('dev', 'developer'))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('only a platform admin can change it', async () => {
    await expect(call(putHandler, sess('reg', 'admin'), { jobFunctionField: 'department' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(call(putHandler, sess('dev', 'developer'), { jobFunctionField: 'department' })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('refuses a field outside the allowed list', async () => {
    await expect(call(putHandler, sess('plat', 'platform-admin'), { jobFunctionField: 'mail' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a change re-derives the lines in the same call and writes an audit event', async () => {
    const r = await call(putHandler, sess('plat', 'platform-admin'), { jobFunctionField: 'department' })
    expect(r.jobFunctionField).toBe('department')
    const [line] = await t.client<{ job_function: string }[]>`SELECT job_function FROM reporting_line WHERE oid='o1'`
    expect(line!.job_function).toBe('Platform')
    const audit = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'reporting-line-setting-updated'`
    expect(audit).toHaveLength(1)
  })

  it('a save drops cached report answers and returns the stamp the card refetches with', async () => {
    const saved = process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    resetReportCache()
    try {
      let computed = 0
      const read = () => memoizedScan(['setting-test'], async () => ++computed)
      expect(await read()).toBe(1)
      expect(await read()).toBe(1)
      const r = await call(putHandler, sess('plat', 'platform-admin'), { jobFunctionField: 'job_title' })
      expect(typeof r.builtAt).toBe('string')
      expect(await read()).toBe(2)
    } finally {
      if (saved === undefined) delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      else process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = saved
      resetReportCache()
    }
  })

  it('a rebuild takes the setting lock before anything else, so it cannot deadlock with a save', async () => {
    await t.client.begin(async (tx) => {
      await tx`SELECT 1 FROM reporting_line_setting WHERE singleton FOR UPDATE`
      await expect(
        t.client.begin(async (tx2) => {
          await tx2`SET LOCAL lock_timeout = '300ms'`
          await tx2`SELECT rebuild_reporting_lines()`
        }),
      ).rejects.toMatchObject({ code: '55P03' })
    })
  })

})
