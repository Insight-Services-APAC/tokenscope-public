import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { retireUnofferedPreviews } from '../../../server/preview/retire'

let t: TestDb
const REGION = '9a1e0000-0000-4000-8000-00000000ab01'
const UNIT = '9a1e0000-0000-4000-8000-00000000ab02'
const PERSON = '9a1e0000-0000-4000-8000-00000000ab03'

beforeAll(async () => {
  t = await startTestDb()
  const c = t.client
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'ru', 'RU')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type) VALUES (${UNIT}::uuid, ${REGION}::uuid, 'ru.svc', 'ru-svc', 'RU unit', 'bu')`
  await c`INSERT INTO teammate (id, entra_oid, email, role, region_id, org_unit_id, signed_in_at)
          VALUES (${PERSON}::uuid, 'oid-ru', 'ru@x.test', 'developer', ${REGION}::uuid, ${UNIT}::uuid, now())`
  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits, source, model_gap_reason)
          VALUES (${PERSON}::uuid, ${REGION}::uuid, ${UNIT}::uuid, '2026-07-01', 'm365-copilot', 4, 0, 400, 'api-reconciled', 'provider-day-grain')`
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

afterEach(async () => {
  await t.client`DELETE FROM preview_feature_setting`
})

const env = (offer: string) => ({ NUXT_PREVIEW_FEATURES: offer }) as NodeJS.ProcessEnv
const stored = async () =>
  (await t.client<{ m: boolean; b: boolean; by: string | null }[]>`
    SELECT m365_copilot AS m, ai_budget AS b, updated_by::text AS by FROM preview_feature_setting WHERE key = 'policy'`)[0]
const floor = async () => (await t.client<{ f: string | null }[]>`SELECT month_floor AS f FROM v_usage_month_floor`)[0]!.f
const audits = async () =>
  t.client<{ actor_system: string | null; payload: Record<string, unknown> }[]>`
    SELECT actor_system, payload FROM audit_event WHERE event_type = 'preview-features-updated' ORDER BY ts_recorded, id`

describe('retireUnofferedPreviews', () => {
  it('does nothing without a stored row', async () => {
    expect(await retireUnofferedPreviews(t.db, env(''))).toBe(0)
    expect(await stored()).toBeUndefined()
  })

  it('leaves an offered switch on', async () => {
    await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
    expect(await retireUnofferedPreviews(t.db, env('m365-copilot'))).toBe(0)
    expect(await stored()).toMatchObject({ m: true, b: false })
    expect(await floor()).toBe('2026-07')
  })

  it('switches off a switch no longer offered, keeps the offered one, and the Microsoft row leaves the figures', async () => {
    await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, true)`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
    const before = (await audits()).length
    expect(await floor()).toBe('2026-07')

    expect(await retireUnofferedPreviews(t.db, env('ai-budget'))).toBe(1)
    expect(await stored()).toEqual({ m: false, b: true, by: null })
    expect(await floor()).toBeNull()

    const added = (await audits()).slice(before)
    expect(added).toHaveLength(1)
    expect(added[0]!.actor_system).toBe('worker-dispatch')
    expect(added[0]!.payload).toEqual({ reason: 'no-longer-offered', switchedOff: 1 })
    expect(JSON.stringify(added[0]!.payload)).not.toMatch(/m365|microsoft/i)

    expect(await retireUnofferedPreviews(t.db, env('ai-budget'))).toBe(0)
    expect((await audits()).length).toBe(before + 1)
  })
})
