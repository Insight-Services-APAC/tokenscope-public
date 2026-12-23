// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import {
  GOV_VELOCITY_SPIKE_THRESHOLD,
  GOV_RECONCILIATION_GAP_THRESHOLD,
  GOV_RECONCILIATION_EPSILON_USD,
  GOV_RECONCILIATION_LAG_BUFFER_HOURS,
  GOV_WORK_ASSISTANT_SOURCE,
  GOV_WORK_DETECTION_SOURCE,
  GOVERNANCE_SETTING_KEYS,
  resolveGovernanceSetting,
  resolveGovernanceSettings,
  loadGovernanceSettingResolver,
} from '../../../server/utils/governance-settings'
import adminGet from '../../../server/api/v1/admin/governance-settings/index.get'
import adminPut from '../../../server/api/v1/admin/governance-settings/index.put'
import adminDelete from '../../../server/api/v1/admin/governance-settings/index.delete'
import resolvedGet from '../../../server/api/v1/governance/settings.get'

let t: TestDb
let regionId: string
let otherRegionId: string
let ouId: string
let finopsId: string
let adminId: string
let devId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'gs-r', displayName: 'GS R' }).returning()
  regionId = r!.id
  const [r2] = await t.db.insert(schema.region).values({ code: 'gs-o', displayName: 'GS Other' }).returning()
  otherRegionId = r2!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'gs.svc', code: 'gs-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const [f] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-gs-fin', email: 'gs-fin@x.test', role: 'platform-admin', regionId, orgUnitId: ouId })
    .returning()
  finopsId = f!.id
  const [a] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-gs-admin', email: 'gs-admin@x.test', role: 'admin', regionId, orgUnitId: ouId })
    .returning()
  adminId = a!.id
  const [d] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-gs-dev', email: 'gs-dev@x.test', role: 'developer', regionId, orgUnitId: ouId })
    .returning()
  devId = d!.id
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(opts: { method: string; body?: unknown; session: Session; url?: string }) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method,
    path: opts.url ?? '/x',
    context: { params: {} },
    node: {
      req: {
        method: opts.method,
        url: opts.url ?? '/x',
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof adminPut>[0]
}

const finops = (): Session => ({ teammateId: finopsId, email: 'gs-fin@x.test', displayName: 'Fin', role: 'platform-admin', regionId, orgPath: 'gs.svc' })
const admin = (): Session => ({ teammateId: adminId, email: 'gs-admin@x.test', displayName: 'Admin', role: 'admin', regionId, orgPath: 'gs.svc' })
const dev = (): Session => ({ teammateId: devId, email: 'gs-dev@x.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'gs.svc' })

describe('resolver precedence + fail-loud', () => {
  it('returns the seeded platform defaults (the previously hard-coded constants)', async () => {
    const resolved = await resolveGovernanceSettings(t.db, [
      GOV_VELOCITY_SPIKE_THRESHOLD,
      GOV_RECONCILIATION_GAP_THRESHOLD,
      GOV_RECONCILIATION_EPSILON_USD,
      GOV_RECONCILIATION_LAG_BUFFER_HOURS,
    ], regionId)
    expect(resolved).toEqual({
      [GOV_VELOCITY_SPIKE_THRESHOLD]: 0.25,
      [GOV_RECONCILIATION_GAP_THRESHOLD]: 0.1,
      [GOV_RECONCILIATION_EPSILON_USD]: 0.01,
      [GOV_RECONCILIATION_LAG_BUFFER_HOURS]: 48,
    })
  })

  it('a region override beats the platform row; other regions still inherit', async () => {
    await adminPut(ev({
      method: 'PUT',
      body: { key: GOV_VELOCITY_SPIKE_THRESHOLD, scope_type: 'region', region_id: regionId, value: 0.5 },
      session: admin(),
    }))
    expect(await resolveGovernanceSetting(t.db, GOV_VELOCITY_SPIKE_THRESHOLD, regionId)).toBe(0.5)
    expect(await resolveGovernanceSetting(t.db, GOV_VELOCITY_SPIKE_THRESHOLD, otherRegionId)).toBe(0.25)
    expect(await resolveGovernanceSetting(t.db, GOV_VELOCITY_SPIKE_THRESHOLD)).toBe(0.25)
    const fn = await loadGovernanceSettingResolver(t.db, GOV_VELOCITY_SPIKE_THRESHOLD)
    expect(fn(regionId)).toBe(0.5)
    expect(fn(otherRegionId)).toBe(0.25)
    expect(fn(null)).toBe(0.25)
  })

  it('a missing key throws (broken deploy, not a silent default)', async () => {
    await expect(resolveGovernanceSetting(t.db, 'no.such_dial', regionId)).rejects.toThrow(/no platform row/)
    await expect(loadGovernanceSettingResolver(t.db, 'no.such_dial')).rejects.toThrow(/no platform row/)
  })
})

describe('PUT validation + scope authority', () => {
  it('rejects an unknown key with 400', async () => {
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: 'velocity.bogus', scope_type: 'platform', value: 0.3 }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('rejects out-of-bounds values with 400 (exclusive minimums included)', async () => {
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: GOV_VELOCITY_SPIKE_THRESHOLD, scope_type: 'platform', value: 0 }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: GOV_RECONCILIATION_GAP_THRESHOLD, scope_type: 'platform', value: 1.5 }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: GOV_RECONCILIATION_LAG_BUFFER_HOURS, scope_type: 'platform', value: 721 }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a region admin cannot write the PLATFORM scope (403)', async () => {
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: GOV_RECONCILIATION_GAP_THRESHOLD, scope_type: 'platform', value: 0.2 }, session: admin() })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a region admin cannot write ANOTHER region (403 via requireRegionScope)', async () => {
    await expect(
      adminPut(ev({
        method: 'PUT',
        body: { key: GOV_VELOCITY_SPIKE_THRESHOLD, scope_type: 'region', region_id: otherRegionId, value: 0.2 },
        session: admin(),
      })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('region scope against a non-existent region UUID → 404', async () => {
    await expect(
      adminPut(ev({
        method: 'PUT',
        body: { key: GOV_VELOCITY_SPIKE_THRESHOLD, scope_type: 'region', region_id: '00000000-0000-0000-0000-000000000001', value: 0.2 },
        session: finops(),
      })),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('platform-admin sets the platform default; repeated PUTs upsert one row; audited with before/after', async () => {
    await adminPut(ev({ method: 'PUT', body: { key: GOV_RECONCILIATION_EPSILON_USD, scope_type: 'platform', value: 0.05 }, session: finops() }))
    await adminPut(ev({ method: 'PUT', body: { key: GOV_RECONCILIATION_EPSILON_USD, scope_type: 'platform', value: 0.02 }, session: finops() }))
    const rows = await t.db.execute<{ n: string }>(sql`
      SELECT COUNT(*)::text AS n FROM governance_setting
      WHERE key = ${GOV_RECONCILIATION_EPSILON_USD} AND scope_type = 'platform'
    `)
    expect(Number([...rows][0]!.n)).toBe(1)
    expect(await resolveGovernanceSetting(t.db, GOV_RECONCILIATION_EPSILON_USD)).toBe(0.02)

    const audits = await t.client<{ payload: { key: string; before: number | null; after: number } }[]>`
      SELECT payload::jsonb AS payload FROM audit_event
      WHERE event_type = 'governance-setting-changed'
        AND payload->>'key' = ${GOV_RECONCILIATION_EPSILON_USD}
      ORDER BY ts_recorded
    `
    expect(audits.length).toBe(2)
    expect(audits[0]!.payload.before).toBe(0.01)
    expect(audits[0]!.payload.after).toBe(0.05)
    expect(audits[1]!.payload.before).toBe(0.05)
    expect(audits[1]!.payload.after).toBe(0.02)
  })
})

describe('whole numbers only where the page offers whole numbers (issue 845)', () => {
  it('refuses 1.5 hours and 2.5 people with 400, accepts whole values', async () => {
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: GOV_RECONCILIATION_LAG_BUFFER_HOURS, scope_type: 'platform', value: 1.5 }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: 'placement.default_unit_warn_threshold', scope_type: 'platform', value: 2.5 }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    await adminPut(ev({ method: 'PUT', body: { key: GOV_RECONCILIATION_LAG_BUFFER_HOURS, scope_type: 'platform', value: 48 }, session: finops() }))
  })
})

describe('DELETE removes one region value (use the company default, issue 845)', () => {
  const del = (session: Session, key: string, region: string) =>
    adminDelete(ev({ method: 'DELETE', url: `/x?key=${key}&region_id=${region}`, session }))

  afterAll(async () => {
    await adminPut(ev({
      method: 'PUT',
      body: { key: GOV_VELOCITY_SPIKE_THRESHOLD, scope_type: 'region', region_id: regionId, value: 0.5 },
      session: admin(),
    }))
  })

  it('removes the region value, audits before/after, leaves the company default and other regions alone', async () => {
    for (const rid of [regionId, otherRegionId]) {
      await adminPut(ev({
        method: 'PUT',
        body: { key: GOV_VELOCITY_SPIKE_THRESHOLD, scope_type: 'region', region_id: rid, value: 0.4 },
        session: finops(),
      }))
    }
    const platformBefore = await resolveGovernanceSetting(t.db, GOV_VELOCITY_SPIKE_THRESHOLD)
    await del(admin(), GOV_VELOCITY_SPIKE_THRESHOLD, regionId)
    expect(await resolveGovernanceSetting(t.db, GOV_VELOCITY_SPIKE_THRESHOLD, regionId)).toBe(platformBefore)
    expect(await resolveGovernanceSetting(t.db, GOV_VELOCITY_SPIKE_THRESHOLD, otherRegionId)).toBe(0.4)
    const audits = await t.client<{ payload: { before: number; after: number | null; region_id: string } }[]>`
      SELECT payload::jsonb AS payload FROM audit_event
      WHERE event_type = 'governance-setting-cleared' AND payload->>'key' = ${GOV_VELOCITY_SPIKE_THRESHOLD}
    `
    expect(audits.length).toBe(1)
    expect(audits[0]!.payload).toMatchObject({ before: 0.4, after: null, region_id: regionId })
    await del(finops(), GOV_VELOCITY_SPIKE_THRESHOLD, otherRegionId)
  })

  it('404 when there is nothing to remove; a region admin cannot remove another region (403); a developer cannot (403)', async () => {
    await expect(del(admin(), GOV_VELOCITY_SPIKE_THRESHOLD, regionId)).rejects.toMatchObject({ statusCode: 404 })
    await expect(del(admin(), GOV_VELOCITY_SPIKE_THRESHOLD, otherRegionId)).rejects.toMatchObject({ statusCode: 403 })
    await expect(del(dev(), GOV_VELOCITY_SPIKE_THRESHOLD, regionId)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('400 for an unknown key or a missing region; the company default row is never removed', async () => {
    await expect(del(finops(), 'velocity.bogus', regionId)).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      adminDelete(ev({ method: 'DELETE', url: `/x?key=${GOV_VELOCITY_SPIKE_THRESHOLD}`, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await resolveGovernanceSetting(t.db, GOV_VELOCITY_SPIKE_THRESHOLD)).toBe(0.25)
  })
})

describe('projects.pm_own_region_only — a platform-only switch (A4)', () => {
  const KEY = 'projects.pm_own_region_only'

  it('is seeded at 0 and accepts exactly 0 or 1', async () => {
    expect(await resolveGovernanceSetting(t.db, KEY)).toBe(0)
    await expect(
      adminPut(ev({ method: 'PUT', body: { key: KEY, scope_type: 'platform', value: 0.5 }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    await adminPut(ev({ method: 'PUT', body: { key: KEY, scope_type: 'platform', value: 1 }, session: finops() }))
    expect(await resolveGovernanceSetting(t.db, KEY)).toBe(1)
    await adminPut(ev({ method: 'PUT', body: { key: KEY, scope_type: 'platform', value: 0 }, session: finops() }))
  })

  it('refuses a region override, even from platform-admin', async () => {
    for (const session of [finops(), admin()]) {
      await expect(
        adminPut(ev({ method: 'PUT', body: { key: KEY, scope_type: 'region', region_id: regionId, value: 1 }, session })),
      ).rejects.toMatchObject({ statusCode: 400 })
    }
    const rows = await t.client`SELECT 1 FROM governance_setting WHERE key = ${KEY} AND scope_type = 'region'`
    expect(rows.length).toBe(0)
  })

  it('the admin GET marks it as a platform-only switch', async () => {
    const got = (await adminGet(ev({ method: 'GET', session: finops() }))) as { switch_keys: string[]; platform_only_keys: string[] }
    expect([...got.switch_keys].sort()).toEqual([KEY, GOV_WORK_ASSISTANT_SOURCE, GOV_WORK_DETECTION_SOURCE].sort())
    expect(got.platform_only_keys).toContain(KEY)
  })
})

describe('the three reconciliation dials are company-wide only (issue 638)', () => {
  const KEYS = [GOV_RECONCILIATION_GAP_THRESHOLD, GOV_RECONCILIATION_EPSILON_USD, GOV_RECONCILIATION_LAG_BUFFER_HOURS]

  it('refuses a region value for each, with a plain reason, from platform-admin too', async () => {
    for (const key of KEYS) {
      await expect(
        adminPut(ev({ method: 'PUT', body: { key, scope_type: 'region', region_id: regionId, value: 1 }, session: finops() })),
      ).rejects.toMatchObject({
        statusCode: 400,
        data: { detail: expect.stringContaining('cannot be overridden per region') },
      })
    }
    const rows = await t.client`SELECT 1 FROM governance_setting WHERE key LIKE 'reconciliation.%' AND scope_type = 'region'`
    expect(rows.length).toBe(0)
  })

  it('the admin GET lists them as platform-only; Spending fast is not', async () => {
    const got = (await adminGet(ev({ method: 'GET', session: finops() }))) as { platform_only_keys: string[] }
    for (const key of KEYS) expect(got.platform_only_keys).toContain(key)
    expect(got.platform_only_keys).not.toContain(GOV_VELOCITY_SPIKE_THRESHOLD)
  })

  it('an old region row for one is not served as an override', async () => {
    await t.client`
      INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric)
      VALUES (${GOV_RECONCILIATION_EPSILON_USD}, 'region', ${regionId}::uuid, 0.5)`
    try {
      const got = (await resolvedGet(ev({ method: 'GET', session: dev() }))) as {
        settings: Record<string, number>
        scope: { overrides: string[] }
      }
      expect(got.settings[GOV_RECONCILIATION_EPSILON_USD]).toBe(await resolveGovernanceSetting(t.db, GOV_RECONCILIATION_EPSILON_USD))
      expect(got.scope.overrides).toEqual([GOV_VELOCITY_SPIKE_THRESHOLD])
    } finally {
      await t.client`DELETE FROM governance_setting WHERE key = ${GOV_RECONCILIATION_EPSILON_USD} AND scope_type = 'region'`
    }
  })
})

describe('read endpoints', () => {
  it('resolved GET serves any authenticated user their region-effective dials + override keys', async () => {
    const got = (await resolvedGet(ev({ method: 'GET', session: dev() }))) as {
      settings: Record<string, number>
      scope: { region_id: string; overrides: string[] }
    }
    expect(got.scope.region_id).toBe(regionId)
    expect(got.settings[GOV_VELOCITY_SPIKE_THRESHOLD]).toBe(0.5)
    expect(got.settings[GOV_RECONCILIATION_GAP_THRESHOLD]).toBe(0.1)
    expect(got.scope.overrides).toEqual([GOV_VELOCITY_SPIKE_THRESHOLD])
  })

  it('admin list: platform rows + own-region overrides for a region admin', async () => {
    const got = (await adminGet(ev({ method: 'GET', session: admin() }))) as {
      platform: { key: string; value: number }[]
      region_overrides: { key: string; region_id: string; value: number }[]
    }
    expect(got.platform.map((p) => p.key).sort()).toEqual([...GOVERNANCE_SETTING_KEYS].sort())
    expect(got.region_overrides).toHaveLength(1)
    expect(got.region_overrides[0]).toMatchObject({
      key: GOV_VELOCITY_SPIKE_THRESHOLD,
      region_id: regionId,
      value: 0.5,
    })
  })
})

describe('the two work-source switches (issue 1109): off, 0 or 1, and a region may turn one on', () => {
  const KEYS = [GOV_WORK_ASSISTANT_SOURCE, GOV_WORK_DETECTION_SOURCE]

  it('are seeded (the assistant off, detection on by default, issue 1119) and accept exactly 0 or 1', async () => {
    expect(await resolveGovernanceSetting(t.db, GOV_WORK_ASSISTANT_SOURCE)).toBe(0)
    expect(await resolveGovernanceSetting(t.db, GOV_WORK_DETECTION_SOURCE)).toBe(1)
    for (const key of KEYS) {
      await expect(
        adminPut(ev({ method: 'PUT', body: { key, scope_type: 'platform', value: 0.5 }, session: finops() })),
      ).rejects.toMatchObject({ statusCode: 400 })
      await expect(
        adminPut(ev({ method: 'PUT', body: { key, scope_type: 'platform', value: 2 }, session: finops() })),
      ).rejects.toMatchObject({ statusCode: 400 })
    }
  })

  it('a region admin turns one on for their own region only; the company default stays off', async () => {
    await adminPut(ev({ method: 'PUT', body: { key: GOV_WORK_DETECTION_SOURCE, scope_type: 'platform', value: 0 }, session: finops() }))
    for (const key of KEYS) {
      await adminPut(ev({ method: 'PUT', body: { key, scope_type: 'region', region_id: regionId, value: 1 }, session: admin() }))
      expect(await resolveGovernanceSetting(t.db, key, regionId)).toBe(1)
      expect(await resolveGovernanceSetting(t.db, key, otherRegionId)).toBe(0)
      expect(await resolveGovernanceSetting(t.db, key)).toBe(0)
      await expect(
        adminPut(ev({ method: 'PUT', body: { key, scope_type: 'region', region_id: otherRegionId, value: 1 }, session: admin() })),
      ).rejects.toMatchObject({ statusCode: 403 })
      await expect(
        adminPut(ev({ method: 'PUT', body: { key, scope_type: 'platform', value: 1 }, session: admin() })),
      ).rejects.toMatchObject({ statusCode: 403 })
    }
  })

  it('a platform admin turns one on for the company; the admin GET lists them as switches, not platform-only', async () => {
    await adminPut(ev({ method: 'PUT', body: { key: GOV_WORK_DETECTION_SOURCE, scope_type: 'platform', value: 1 }, session: finops() }))
    expect(await resolveGovernanceSetting(t.db, GOV_WORK_DETECTION_SOURCE, otherRegionId)).toBe(1)
    const got = (await adminGet(ev({ method: 'GET', session: finops() }))) as { switch_keys: string[]; platform_only_keys: string[] }
    for (const key of KEYS) {
      expect(got.switch_keys).toContain(key)
      expect(got.platform_only_keys).not.toContain(key)
    }
    await adminPut(ev({ method: 'PUT', body: { key: GOV_WORK_DETECTION_SOURCE, scope_type: 'platform', value: 0 }, session: finops() }))
    await t.client`DELETE FROM governance_setting WHERE key LIKE 'work.%' AND scope_type = 'region'`
  })
})
