// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import type { M365Outcome, ServiceUsageRow } from '../../../server/azure/m365-cost'
import { runM365CreditsPull, evaluateAlerts } from '../../../server/workers/m365-credits-pull'
import { reportCondition } from '../../../server/alerts/engine'
import { m365RunStart } from '../../../server/m365/run-guard'

vi.mock('../../../server/azure/m365-cost', async (orig) => {
  const real = await orig<typeof import('../../../server/azure/m365-cost')>()
  return { ...real, serviceUsage: vi.fn(real.serviceUsage), funding: vi.fn(real.funding), balance: vi.fn(real.balance) }
})
const graph = await import('../../../server/azure/m365-cost')

let t: TestDb
let close: () => Promise<void>
const saved = { ...process.env }
const T1 = '9a1e0000-0000-4000-8000-0000000000b1'

const count = async (table: string) => Number((await t.client.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n)
const openAlerts = async (kind: string) =>
  [...(await t.client`SELECT subject_key FROM alert_condition WHERE kind = ${kind} AND cleared_at IS NULL`)].map((r) => r.subject_key as string)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.STUB_COMPANY = 'demo'
  delete process.env.STUB_ROSTER
  const { server } = await import('../../../tools/perf-run/provider-stub/server.mjs')
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => new Promise((r) => server.close(() => r()))
  process.env.NUXT_GRAPH_DIRECTORY_MODE = 'graph'
  process.env.NUXT_GRAPH_BASE_URL = `${base}/graph/v1.0`
  delete process.env.NUXT_GRAPH_BETA_BASE_URL
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID = 'stand-in-client'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET = 'stand-in-secret'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL = `${base}/oauth2/v2.0/token`
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  const dir = await import('../../../server/azure/directory')
  dir._resetGraphTokenCache()
}, 120_000)

afterAll(async () => {
  await close()
  process.env = saved
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  vi.mocked(graph.serviceUsage).mockClear()
  await t.client`DELETE FROM alert_condition WHERE kind LIKE 'm365-%'`
  for (const tbl of ['m365_read_status', 'm365_balance_snapshot', 'm365_funding_month', 'm365_service_usage', 'm365_service_day', 'm365_tenant', 'preview_feature_setting']) {
    await t.client.unsafe(`DELETE FROM ${tbl}`)
  }
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES (${T1}, 'Fixture')`
})

describe('the credits pull against the stand-in', () => {
  it('stores days, funding and the balance; a second identical pull writes no rows', async () => {
    const first = await runM365CreditsPull(t.db as never)
    expect(first.skipped).toBeUndefined()
    expect(first.days.written).toBeGreaterThan(0)
    expect(first.funding).toBe('ok')
    expect(first.balance).toBe('ok')
    const usage = await count('m365_service_usage')
    expect(usage).toBeGreaterThan(0)
    expect(await count('m365_funding_month')).toBeGreaterThan(0)
    expect(await count('m365_balance_snapshot')).toBe(1)
    expect([...(await t.client`SELECT 1 FROM m365_service_usage WHERE day >= (now() AT TIME ZONE 'UTC')::date`)]).toHaveLength(0)

    const second = await runM365CreditsPull(t.db as never)
    expect(second.days.written).toBe(0)
    expect(second.funding).toBe('unchanged')
    expect(second.balance).toBe('already-taken')
    expect(await count('m365_service_usage')).toBe(usage)
  }, 60_000)

  it('raises the overage alert once for the month (the stand-in funds part of it as overage)', async () => {
    await runM365CreditsPull(t.db as never)
    await runM365CreditsPull(t.db as never)
    const month = new Date().toISOString().slice(0, 7)
    const overage = Number((await t.client`SELECT coalesce(sum(credits), 0)::float AS c FROM m365_funding_month WHERE funding_class = 'overage' AND month = ${`${month}-01`}::date`)[0]!.c)
    expect(await openAlerts('m365-overage')).toEqual(overage > 0 ? [`m365-overage:${month}`] : [])
  }, 60_000)

  it('the switch turned off before the commit leaves nothing written', async () => {
    const real = (await vi.importActual<typeof import('../../../server/azure/m365-cost')>('../../../server/azure/m365-cost')).serviceUsage
    vi.mocked(graph.serviceUsage).mockImplementationOnce(async (day, call) => {
      const out = await real(day, call)
      await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
      return out
    })
    const r = await runM365CreditsPull(t.db as never)
    expect(r.skipped).toBe('switch-off')
    expect(await count('m365_service_usage')).toBe(0)
    expect(await count('m365_service_day')).toBe(0)
    expect(await count('m365_funding_month')).toBe(0)
  }, 60_000)

  it('a missing day past its retry window ends as unavailable without being asked about again', async () => {
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10)
    await t.client`INSERT INTO m365_service_day (day, state, first_missing_at, last_attempt_at) VALUES (${old}::date, 'missing', now() - interval '15 days', now() - interval '15 days')`
    await runM365CreditsPull(t.db as never)
    expect([...(await t.client`SELECT state FROM m365_service_day WHERE day = ${old}::date`)]).toEqual([{ state: 'unavailable' }])
    expect(vi.mocked(graph.serviceUsage).mock.calls.map((c) => c[0])).not.toContain(old)
  }, 60_000)

  it('a disconnect during the run writes nothing more and reopens no alert', async () => {
    const real = (await vi.importActual<typeof import('../../../server/azure/m365-cost')>('../../../server/azure/m365-cost')).serviceUsage
    vi.mocked(graph.serviceUsage).mockImplementationOnce(async (day, call) => {
      const out = await real(day, call)
      await t.client`UPDATE m365_tenant SET disconnected_at = now()`
      return out
    })
    const r = await runM365CreditsPull(t.db as never)
    expect(r.skipped).toBe('not-connected')
    expect(await count('m365_service_usage')).toBe(0)
    expect(await count('m365_funding_month')).toBe(0)
    expect([...(await t.client`SELECT 1 FROM alert_condition WHERE kind LIKE 'm365-%' AND cleared_at IS NULL`)]).toHaveLength(0)
  }, 60_000)

  it('a changed report stores nothing and raises one item, which the next good read clears', async () => {
    const schema: M365Outcome<ServiceUsageRow> = { kind: 'schema', detail: 'value[0].consumedQuantity: expected number' }
    vi.mocked(graph.serviceUsage).mockResolvedValueOnce(schema)
    await runM365CreditsPull(t.db as never)
    expect(await count('m365_service_usage')).toBe(0)
    expect(await openAlerts('m365-report-changed')).toEqual(['m365-read:service'])
    const [st] = [...(await t.client`SELECT schema_failed_at FROM m365_read_status WHERE read = 'service'`)]
    expect(st?.schema_failed_at).not.toBeNull()

    vi.mocked(graph.serviceUsage).mockResolvedValueOnce(schema)
    await runM365CreditsPull(t.db as never)
    expect(await openAlerts('m365-report-changed')).toEqual(['m365-read:service'])

    await runM365CreditsPull(t.db as never)
    expect(await count('m365_service_usage')).toBeGreaterThan(0)
    expect(await openAlerts('m365-report-changed')).toEqual([])
  }, 60_000)

  it('a row for another day or month stores nothing and keeps the last good figures', async () => {
    await runM365CreditsPull(t.db as never)
    const usage = await count('m365_service_usage')
    const funding = await count('m365_funding_month')
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    await t.client`DELETE FROM m365_service_day WHERE day = ${yesterday}::date`
    await t.client`DELETE FROM m365_service_usage WHERE day = ${yesterday}::date`
    const before = await count('m365_service_usage')
    vi.mocked(graph.serviceUsage).mockResolvedValueOnce({ kind: 'ok', rows: [{ usageDate: '2020-01-01', serviceId: 'cowork', consumedQuantity: 5 }], duplicates: 0 } as never)
    vi.mocked(graph.funding).mockResolvedValueOnce({ kind: 'ok', rows: [{ month: '2020-01', fundingClass: 'prepaid', consumedQuantity: 1 }], duplicates: 0 } as never)
    await runM365CreditsPull(t.db as never)
    expect(await count('m365_service_usage')).toBe(before)
    expect([...(await t.client`SELECT 1 FROM m365_service_day WHERE day = ${yesterday}::date`)]).toHaveLength(0)
    expect(await count('m365_funding_month')).toBe(funding)
    expect((await openAlerts('m365-report-changed')).sort()).toEqual(['m365-read:funding', 'm365-read:service'])
    expect(usage).toBeGreaterThan(0)
  }, 60_000)

  it('the overage alert clears when the month has no overage any more', async () => {
    await runM365CreditsPull(t.db as never)
    const month = new Date().toISOString().slice(0, 7)
    await reportCondition(t.db as never, 'm365-overage', { key: `m365-overage:${month}` }, { line: 'x', href: '/reporting?scope=finance', month, detectedOn: month, credits: 1 })
    vi.mocked(graph.funding).mockResolvedValueOnce({ kind: 'ok', rows: [{ month, fundingClass: 'prepaid', consumedQuantity: 10 }], duplicates: 0 } as never)
    await t.client`DELETE FROM m365_funding_month`
    await runM365CreditsPull(t.db as never)
    expect(await openAlerts('m365-overage')).toEqual([])
  }, 60_000)

  it('reads nothing while off or with no tenant connected', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    expect((await runM365CreditsPull(t.db as never)).skipped).toBe('switch-off')
    await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    await t.client`UPDATE m365_tenant SET disconnected_at = now()`
    expect((await runM365CreditsPull(t.db as never)).skipped).toBe('not-connected')
    expect(graph.serviceUsage).not.toHaveBeenCalled()
  }, 60_000)
})

describe('the prepaid run-out alerts at 14 and 7 days', () => {
  const today = () => new Date().toISOString().slice(0, 10)
  const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)

  async function seed(remaining: number) {
    await t.client`DELETE FROM m365_service_usage`
    await t.client`DELETE FROM m365_service_day`
    await t.client`DELETE FROM m365_funding_month`
    await t.client`DELETE FROM m365_balance_snapshot`
    for (let i = 4; i <= 10; i++) {
      await t.client`INSERT INTO m365_service_day (day, state) VALUES (${ago(i)}::date, 'complete')`
      await t.client`INSERT INTO m365_service_usage (day, service_id, credits) VALUES (${ago(i)}::date, 'cowork', 100)`
    }
    await t.client`INSERT INTO m365_funding_month (month, funding_class, credits) VALUES (${`${today().slice(0, 7)}-01`}::date, 'prepaid', 5000)`
    await t.client`INSERT INTO m365_balance_snapshot (snapshot_day, billing_method, purchased, consumed, remaining) VALUES (${today()}::date, 'prepaid', 9000, 1000, ${remaining})`
  }
  async function evaluate() {
    const start = await m365RunStart(t.db as never)
    if ('skipped' in start) throw new Error(`run did not start: ${start.skipped}`)
    await evaluateAlerts(t.db as never, start.token, today())
  }
  const open = async () => (await openAlerts('m365-prepaid-runout')).sort()

  it('raises nothing while the run-out is more than 14 days away', async () => {
    await seed(2000)
    await evaluate()
    expect(await open()).toEqual([])
  })

  it('raises the 14-day item once the projection reaches 14 days, not the 7-day one', async () => {
    await seed(1300)
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14'])
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14'])
    expect([...(await t.client`SELECT 1 FROM alert_condition WHERE kind = 'm365-prepaid-runout' AND subject_key = 'm365-prepaid-runout:14'`)]).toHaveLength(1)
  })

  it('raises the 7-day item as well once the projection reaches 7 days', async () => {
    await seed(1300)
    await evaluate()
    await t.client`UPDATE m365_balance_snapshot SET remaining = 600`
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14', 'm365-prepaid-runout:7'])
  })

  it('clears the 7-day item when the projection moves back out past 7 days, keeping the 14-day one', async () => {
    await seed(600)
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14', 'm365-prepaid-runout:7'])
    await t.client`UPDATE m365_balance_snapshot SET remaining = 1100`
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14'])
  })

  it('clears the 14-day item when the projection moves back out past 14 days', async () => {
    await seed(1300)
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14'])
    await t.client`UPDATE m365_balance_snapshot SET remaining = 2000`
    await evaluate()
    expect(await open()).toEqual([])
  })

  it('keeps both warnings open when there is no projection to judge them by', async () => {
    await seed(600)
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14', 'm365-prepaid-runout:7'])
    await t.client`DELETE FROM m365_service_usage`
    await t.client`DELETE FROM m365_service_day`
    await evaluate()
    expect(await open()).toEqual(['m365-prepaid-runout:14', 'm365-prepaid-runout:7'])
  })

  it('closes the single item the first release raised, so the two thresholds own the condition', async () => {
    await seed(2000)
    await reportCondition(t.db as never, 'm365-prepaid-runout', { key: 'm365-prepaid-runout' }, { line: 'old', href: '/reporting?scope=finance', days: 3, remaining: 1, dailyBurn: 1 })
    expect(await open()).toEqual(['m365-prepaid-runout'])
    await evaluate()
    expect(await open()).toEqual([])
  })
})
