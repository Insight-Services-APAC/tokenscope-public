// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as schema from '../../../drizzle/schema'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { runReconciliationBackfill, BACKFILL_CHUNK_DAYS } from '../../../server/workers/reconciliation-backfill'
import { ADAPTER_FACTORIES } from '../../../server/reconciliation/adapters/registry'
import type { LoginDayAssertions, ReconciledLine } from '../../../server/reconciliation/types'
import type { BillingReportClient } from '../../../server/workers/copilot-pool-bill'
import { runCopilotPoolBill } from '../../../server/workers/copilot-pool-bill'
import { sourceForGithubEnterprise } from '../../../server/workers/provider-transform-github'
import { closeReportingSnapshot } from '../../../server/governance/reporting-snapshot'
import backfillPost from '../../../server/api/v1/admin/reconciliation/backfill.post'
import backfillGet from '../../../server/api/v1/admin/reconciliation/backfill.get'

let t: TestDb
let regionId = ''
let ouId = ''
let finopsId = ''
let devId = ''
let targetTeammateId = ''
let instanceId = ''
let entReconciledId = ''
let entIndicativeId = ''

// why(invariant): a finished GitHub backfill recomputes the overage split of the months it changed; tests hand it a billing report instead of GitHub.
const noBill: BillingReportClient = { getEnterpriseBillingUsage: async () => ({ usageItems: [] }) }

const SECRET = 'ent-bf-key'
const ENV_KEY = 'NUXT_GITHUB_PAT_ENT_BF_KEY'

function daysAgo(n: number): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - n)
  return d.toISOString().slice(0, 10)
}
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
function slicesFor(start: string, end: string): string[] {
  const out: string[] = []
  let c = start
  while (c <= end) {
    const e = addDays(c, BACKFILL_CHUNK_DAYS - 1)
    const sliceEnd = e < end ? e : end
    out.push(`${c}..${sliceEnd}`)
    c = addDays(sliceEnd, 1)
  }
  return out
}

function ev(opts: { method: string; body?: unknown; session: Session; params?: Record<string, string> }) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method, path: '/x', context: { params: opts.params ?? {} },
    node: {
      req: { method: opts.method, url: '/x', body: opts.body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers, 'content-type': 'application/json' } } },
      res: {
        _headers: {} as Record<string, string | string[]>, statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] }, setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' }, appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof backfillPost>[0]
}
const finops = (): Session => ({ teammateId: finopsId, email: 'bf-fin@x.test', displayName: 'Fin', role: 'platform-admin', regionId, orgPath: 'bf.svc' })
const dev = (): Session => ({ teammateId: devId, email: 'bf-dev@x.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'bf.svc' })
const regionAdmin = (): Session => ({ teammateId: '9a1e0000-0000-4000-8000-0000000000b3', email: 'bf-ra@x.test', displayName: 'RA', role: 'admin', regionId, orgPath: 'bf.svc' })

beforeAll(async () => {
  t = await startTestDb(); process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'bf-r', displayName: 'BF' }).returning(); regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'bf.svc', code: 'bf-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true }).returning(); ouId = o!.id
  const [f] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-bf-fin', email: 'bf-fin@x.test', role: 'platform-admin', regionId, orgUnitId: ouId }).returning(); finopsId = f!.id
  const [d] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-bf-dev', email: 'bf-dev@x.test', role: 'developer', regionId, orgUnitId: ouId }).returning(); devId = d!.id
  const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-bf-tgt', email: 'bf-tgt@x.test', regionId, orgUnitId: ouId }).returning(); targetTeammateId = tm!.id
  instanceId = '11111111-1111-1111-1111-111111111111'
  await t.db.insert(schema.instanceAttestation).values({ instanceId, principalOid: 'oid-bf-tgt', teammateId: targetTeammateId, projectCodeHash: 'h', rawProjectCode: 'BF', tool: 'copilot-cli', tsStart: new Date('2026-06-01T00:00:00Z'), regionId, orgUnitId: ouId })
  const [er] = await t.db.insert(schema.providerEnterprise).values({ provider: 'github', externalId: 'ent-bf', displayName: 'BF Ent', reconciliationMode: 'reconciled', billing: 'tracked', credentialSecretName: SECRET }).returning(); entReconciledId = er!.id
  const [ei] = await t.db.insert(schema.providerEnterprise).values({ provider: 'github', externalId: 'ent-bf-ind', displayName: 'BF Ind', reconciliationMode: 'indicative', billing: 'tracked' }).returning(); entIndicativeId = ei!.id
}, 180_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)
beforeEach(async () => {
  await t.client`DELETE FROM reconciliation_backfill_request`
  await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${targetTeammateId}::uuid`
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${targetTeammateId}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${targetTeammateId}::uuid`
  Reflect.deleteProperty(process.env, ENV_KEY)
})

describe('backfill endpoint (POST/GET)', () => {
  it('platform-admin enqueues a valid backfill (github enterprise, 30 days back)', async () => {
    const res = (await backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(30) } }))) as { status: string; provider: string; externalRef: string }
    expect(res.status).toBe('pending')
    expect(res.provider).toBe('github')
    expect(res.externalRef).toBe('ent-bf')
    const [row] = await t.client<{ status: string; end_date: string }[]>`SELECT status, end_date::text AS end_date FROM reconciliation_backfill_request WHERE provider='github' AND external_ref='ent-bf'`
    expect(row!.status).toBe('pending')
    // why(provider): GitHub has no finished report for the day still running, so its window ends yesterday.
    expect(row!.end_date).toBe(daysAgo(1))
  })

  it('rejects a non-admin (developer) with 403', async () => {
    await expect(backfillPost(ev({ method: 'POST', session: dev(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(30) } }))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('rejects a region admin with 403 and enqueues nothing (platform-admin only)', async () => {
    const before = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM reconciliation_backfill_request`
    await expect(backfillPost(ev({ method: 'POST', session: regionAdmin(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(30) } }))).rejects.toMatchObject({ statusCode: 403 })
    const after = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM reconciliation_backfill_request`
    expect(after[0]!.n).toBe(before[0]!.n)
  })

  it('rejects a startDate more than 90 days ago (400)', async () => {
    await expect(backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(120) } }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('rejects a future startDate (400)', async () => {
    await expect(backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(-5) } }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('rejects a non-reconciled (indicative) scope (400)', async () => {
    await expect(backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entIndicativeId, startDate: daysAgo(30) } }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('404s an unknown target', async () => {
    await expect(backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: '99999999-9999-9999-9999-999999999999', startDate: daysAgo(30) } }))).rejects.toMatchObject({ statusCode: 404 })
  })

  it('409s a second in-flight backfill for the same scope', async () => {
    await backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(30) } }))
    await expect(backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(10) } }))).rejects.toMatchObject({ statusCode: 409 })
  })

  it('GitHub: a backfill from yesterday is a valid 1-day window, and one for today only is refused with the reason and queues nothing', async () => {
    const asked = (startDate: string) => backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate } }))
    await expect(asked(daysAgo(0))).rejects.toMatchObject({ statusCode: 400, data: { detail: expect.stringContaining(`Start on ${daysAgo(1)} or earlier`) } })
    const none = await t.client`SELECT 1 FROM reconciliation_backfill_request`
    expect(none).toHaveLength(0)
    await asked(daysAgo(1))
    const [row] = await t.client<{ start_date: string; end_date: string }[]>`SELECT start_date::text AS start_date, end_date::text AS end_date FROM reconciliation_backfill_request WHERE external_ref='ent-bf'`
    expect(row).toEqual({ start_date: daysAgo(1), end_date: daysAgo(1) })
  })

  it('Anthropic: a backfill still runs to today, and one for today only is still accepted', async () => {
    const [org] = await t.db.insert(schema.providerOrg).values({ provider: 'anthropic', externalOrgId: 'org-bf-ant', displayName: 'BF Ant', reconciliationMode: 'reconciled', billing: 'tracked' }).returning()
    try {
      const res = (await backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'org', targetId: org!.id, startDate: daysAgo(0) } }))) as { startDate: string; endDate: string }
      expect(res).toMatchObject({ startDate: daysAgo(0), endDate: daysAgo(0) })
    } finally {
      await t.client`DELETE FROM reconciliation_backfill_request`
      await t.client`DELETE FROM provider_org WHERE id = ${org!.id}::uuid`
    }
  })

  it('GET lists recent requests', async () => {
    await backfillPost(ev({ method: 'POST', session: finops(), body: { targetKind: 'enterprise', targetId: entReconciledId, startDate: daysAgo(30) } }))
    const out = (await backfillGet(ev({ method: 'GET', session: finops() }))) as { requests: Array<{ externalRef: string; status: string }> }
    expect(out.requests.some((r) => r.externalRef === 'ent-bf' && r.status === 'pending')).toBe(true)
  })
})

describe('reconciliation-backfill worker', () => {
  async function enqueue(startDate: string, endDate: string): Promise<void> {
    await t.client`
      INSERT INTO reconciliation_backfill_request (provider, target_kind, external_ref, display_name, start_date, end_date)
      VALUES ('github', 'enterprise', 'ent-bf', 'BF Ent', ${startDate}::date, ${endDate}::date)`
  }

  it('claims nothing when the queue is empty', async () => {
    const res = await runReconciliationBackfill(t.db)
    expect(res.claimed).toBe(0)
  })

  it('marks a request FAILED when the credential cannot be resolved (no secret wired)', async () => {
    await enqueue(daysAgo(30), daysAgo(0))
    const res = await runReconciliationBackfill(t.db)
    expect(res.claimed).toBe(1)
    expect(res.status).toBe('failed')
    const [row] = await t.client<{ status: string; error: string }[]>`SELECT status, error FROM reconciliation_backfill_request WHERE external_ref='ent-bf'`
    expect(row!.status).toBe('failed')
    expect(row!.error).toMatch(/credential/i)
  })

  it('CONTINUES an in-progress RUNNING request (resume after a budget-exhausted/crashed tick)', async () => {
    await t.client`
      INSERT INTO reconciliation_backfill_request (provider, target_kind, external_ref, start_date, end_date, status, cursor_date, claimed_at, started_at)
      VALUES ('github','enterprise','ent-bf', ${daysAgo(30)}::date, ${daysAgo(0)}::date, 'running', ${daysAgo(20)}::date, now(), now())`
    const res = await runReconciliationBackfill(t.db)
    expect(res.claimed).toBe(1)
    const [row] = await t.client<{ status: string }[]>`SELECT status FROM reconciliation_backfill_request WHERE external_ref='ent-bf'`
    expect(row!.status).toBe('failed')
  })

  describe('happy path + chunking (injected adapter)', () => {
    const realGithub = ADAPTER_FACTORIES.github
    let pulled: string[] = []
    const WIN_START = daysAgo(13)
    const WIN_END = daysAgo(8)
    const REAL_DAY = daysAgo(10)
    const BIG = 600_000

    beforeEach(() => {
      pulled = []
      process.env[ENV_KEY] = 'fake-pat'
      const line: ReconciledLine = {
        provider: 'github', enterpriseRef: 'ent-bf', licenseOrg: 'org-bf', periodDate: REAL_DAY,
        subject: { kind: 'teammate', teammateId: targetTeammateId }, category: 'copilot_interactive',
        unit: { quantity: 3400, unitType: 'ai-credits' }, facets: { gross: 3400, discount: 0, net: 0 },
        rateUsdPerUnit: '0.01', amountUsd: '34.00', spendClass: 'indicative', indicativeReason: 'copilot-pre-billing', raw: {},
      }
      ADAPTER_FACTORIES.github = (() => ({
        pull: async (w: { startDate: string; endDate: string }) => {
          pulled.push(`${w.startDate}..${w.endDate}`)
          return REAL_DAY >= w.startDate && REAL_DAY <= w.endDate ? [line] : []
        },
      })) as typeof realGithub
    })
    afterEach(() => { ADAPTER_FACTORIES.github = realGithub })

    it('pulls the window in consecutive slices, writes reconciliation truth, and surfaces §A unaccounted', async () => {
      await t.db.insert(schema.attributionRecord).values({
        instanceId, claudeSessionId: 'bf-otel', teammateId: targetTeammateId, regionId, orgUnitId: ouId, tool: 'copilot-cli',
        model: 'gpt', tokenType: 'output', tokens: 1000n, costUsd: '19.00', fidelityTier: 'tier-1', costBasis: 'estimated',
        tsEvent: new Date(`${REAL_DAY}T12:00:00Z`), sourceRunId: '22222222-2222-2222-2222-222222222222',
      })
      await enqueue(WIN_START, WIN_END)

      const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: noBill })
      expect(res.status).toBe('succeeded')
      expect(pulled).toEqual(slicesFor(WIN_START, WIN_END))
      const [rec] = await t.client<{ usd: string }[]>`SELECT actual_usd::text AS usd FROM reconciliation_record WHERE teammate_id=${targetTeammateId}::uuid AND provider='github' AND period_date=${REAL_DAY}::date`
      expect(Number(rec!.usd)).toBeCloseTo(34, 2)
      const [unacc] = await t.client<{ cost: string }[]>`SELECT cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id=${targetTeammateId}::uuid AND day=${REAL_DAY}::date AND tool='copilot-cli'`
      expect(Number(unacc!.cost)).toBeCloseTo(15, 2)
    })

    it('budget-limited: one slice per invocation, monotonic cursor, no missed/dup days, then completes', async () => {
      const expected = slicesFor(WIN_START, WIN_END)
      await enqueue(WIN_START, WIN_END)
      let prevCursor = WIN_START
      for (let i = 0; i < expected.length; i++) {
        const r = await runReconciliationBackfill(t.db, { budgetMs: 0, billingClient: noBill })
        const [c] = await t.client<{ cur: string | null }[]>`SELECT cursor_date::text AS cur FROM reconciliation_backfill_request WHERE external_ref='ent-bf'`
        if (i < expected.length - 1) {
          expect(r.status).toBe('running')
          expect(c!.cur! > prevCursor).toBe(true)
          prevCursor = c!.cur!
        } else {
          expect(r.status).toBe('succeeded')
        }
      }
      expect(pulled).toEqual(expected)
    })

    it('RESUMES from cursor_date — only pulls the remaining slices, then completes', async () => {
      await t.client`
        INSERT INTO reconciliation_backfill_request (provider, target_kind, external_ref, start_date, end_date, status, cursor_date, started_at, claimed_at)
        VALUES ('github','enterprise','ent-bf', ${WIN_START}::date, ${WIN_END}::date, 'running', ${REAL_DAY}::date, now(), now())`
      const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: noBill })
      expect(res.status).toBe('succeeded')
      expect(pulled).toEqual(slicesFor(REAL_DAY, WIN_END))
    })
  })
})

describe('reconciliation-backfill: a corrected Copilot day and the months it changed (issues 1133, 1142)', () => {
  // why(invariant): recording a month is a snapshot, not a lock, so a backfill recomputes a recorded month like an open one.
  const realGithub = ADAPTER_FACTORIES.github
  const BIG = 600_000
  const LOGIN = 'bf-login'

  function monthStartAgo(n: number): string {
    const d = new Date()
    d.setUTCDate(1)
    d.setUTCMonth(d.getUTCMonth() - n)
    return d.toISOString().slice(0, 10)
  }

  function copilotLine(day: string, usd: string): ReconciledLine {
    return {
      provider: 'github', enterpriseRef: 'ent-bf', licenseOrg: 'org-bf', periodDate: day,
      subject: { kind: 'teammate', teammateId: targetTeammateId }, category: 'copilot_interactive',
      unit: { quantity: Number(usd) * 100, unitType: 'ai-credits' }, facets: { gross: Number(usd) * 100, discount: 0, net: 0 },
      rateUsdPerUnit: '0.01', amountUsd: usd, spendClass: 'indicative', indicativeReason: 'copilot-pre-billing',
      raw: { login: LOGIN, periodDate: day },
    }
  }

  function injectAdapter(day: string, usd: string, opts: { fail?: boolean } = {}): void {
    ADAPTER_FACTORIES.github = (() => ({
      pull: async () => [],
      pullWithAssertions: async (w: { startDate: string; endDate: string }) => {
        const assertions: LoginDayAssertions = { enterpriseRef: 'ent-bf', asserted: new Map(), failed: 0 }
        if (day < w.startDate || day > w.endDate) return { lines: [], assertions }
        if (opts.fail) return { lines: [], assertions: { ...assertions, failed: 1 } }
        assertions.asserted.set(day, new Set([LOGIN]))
        return { lines: [copilotLine(day, usd)], assertions }
      },
    })) as unknown as typeof realGithub
  }

  async function enqueueDay(day: string): Promise<void> {
    await t.client`
      INSERT INTO reconciliation_backfill_request (provider, target_kind, external_ref, display_name, start_date, end_date)
      VALUES ('github', 'enterprise', 'ent-bf', 'BF Ent', ${day}::date, ${day}::date)`
  }

  const overageBill: BillingReportClient = {
    getEnterpriseBillingUsage: async () => ({
      usageItems: [
        {
          date: monthStartAgo(3), product: 'Copilot', sku: 'Copilot AI Credits', quantity: 0, unitType: '', pricePerUnit: 0,
          grossAmount: 60, discountAmount: 10, netAmount: 50, organizationName: null, repositoryName: null,
        },
      ],
    }),
  }

  async function split(month: string) {
    return t.client<{ cou: string | null; allocated: string; weight: string; policy: string }[]>`
      SELECT cost_owning_unit_id::text AS cou, allocated_usd::text AS allocated, weight::text AS weight, policy
        FROM copilot_overage_allocation
       WHERE provider_enterprise_id = ${entReconciledId}::uuid AND month = ${month}::date
       ORDER BY cost_owning_unit_id NULLS FIRST`
  }

  async function recordOf(month: string) {
    const head = await t.client`
      SELECT closed_at::text AS closed_at, attributed_usd::text AS a, chargeable_usd::text AS c, exempt_usd::text AS e, units_recorded
        FROM reporting_snapshot WHERE period_month = ${month}::date`
    const charges = await t.client`
      SELECT cost_owning_unit_id::text AS cou, tool, charge_usd::text AS usd
        FROM reporting_snapshot_charge WHERE period_month = ${month}::date
       ORDER BY cost_owning_unit_id NULLS FIRST, tool NULLS FIRST, charge_usd`
    return { head: [...head], charges: [...charges] }
  }

  beforeEach(async () => {
    process.env[ENV_KEY] = 'fake-pat'
    await t.client`
      INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug, source, verified_at)
      VALUES (${targetTeammateId}::uuid, 'github', ${LOGIN}, 'username', ${LOGIN}, 'ent-bf', 'directory-sync', now())
      ON CONFLICT DO NOTHING`
    await t.client`DELETE FROM copilot_overage_allocation WHERE provider_enterprise_id = ${entReconciledId}::uuid`
    await t.client`DELETE FROM copilot_repo_spend WHERE provider_enterprise_id = ${entReconciledId}::uuid`
    await t.client`DELETE FROM copilot_pool_bill WHERE provider_enterprise_id = ${entReconciledId}::uuid`
    await t.client`DELETE FROM provider_usage_fact WHERE source = ${sourceForGithubEnterprise('ent-bf')}`
    await t.client`DELETE FROM reporting_snapshot_charge WHERE period_month = ${monthStartAgo(3)}::date`
    await t.client`DELETE FROM reporting_snapshot WHERE period_month = ${monthStartAgo(3)}::date`
  })
  afterEach(() => { ADAPTER_FACTORIES.github = realGithub })

  it('15. a finished day GitHub did not return whole fails the backfill and is named', async () => {
    const day = daysAgo(10)
    injectAdapter(day, '34.00', { fail: true })
    await enqueueDay(day)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: noBill })
    warn.mockRestore()
    expect(res.status).toBe('failed')
    expect(res.unasserted).toBe(1)
    const [row] = await t.client<{ status: string; error: string }[]>`SELECT status, error FROM reconciliation_backfill_request WHERE external_ref = 'ent-bf'`
    expect(row!.status).toBe('failed')
    expect(row!.error).toBe(`GitHub did not return 1 day whole: ${day}. The usage it left out is unchanged in TokenScope; request the backfill again`)
  })

  it('migration 0272 cuts a queued request back to the last finished day and fails a running one whose incomplete days were not kept, keeping its count; a second run changes nothing', async () => {
    const put = (provider: string, ref: string, status: string, start: string, end: string, cursor: string | null, unasserted: number) =>
      t.client`INSERT INTO reconciliation_backfill_request (provider, target_kind, external_ref, start_date, end_date, status, cursor_date, unasserted)
        VALUES (${provider}, ${provider === 'github' ? 'enterprise' : 'org'}, ${ref}, ${start}::date, ${end}::date, ${status}, ${cursor}::date, ${unasserted})`
    await put('github', 'm-queued', 'pending', daysAgo(5), daysAgo(0), null, 0)
    await put('github', 'm-running', 'running', daysAgo(5), daysAgo(0), daysAgo(2), 3)
    await put('github', 'm-done', 'failed', daysAgo(5), daysAgo(0), null, 1)
    await put('anthropic', 'm-ant', 'pending', daysAgo(5), daysAgo(0), null, 0)
    const file = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../drizzle/migrations/0272_backfill_incomplete_days.sql'), 'utf8')
    const rows = async () => [...(await t.client<{ ref: string; end: string; cur: string | null; n: number; status: string; again: boolean }[]>`
      SELECT external_ref AS ref, end_date::text AS end, cursor_date::text AS cur, unasserted AS n, status, COALESCE(error LIKE '%request the backfill again', FALSE) AS again FROM reconciliation_backfill_request WHERE external_ref LIKE 'm-%' ORDER BY 1`)]
    await t.client.unsafe(file)
    const after = await rows()
    expect(after).toEqual([
      { ref: 'm-ant', end: daysAgo(0), cur: null, n: 0, status: 'pending', again: false },
      { ref: 'm-done', end: daysAgo(0), cur: null, n: 1, status: 'failed', again: false },
      { ref: 'm-queued', end: daysAgo(1), cur: null, n: 0, status: 'pending', again: false },
      { ref: 'm-running', end: daysAgo(1), cur: daysAgo(2), n: 3, status: 'failed', again: true },
    ])
    await t.client.unsafe(file)
    expect(await rows()).toEqual(after)
  })

  it('15. over several days and several worker runs, only the days that were not whole are named', async () => {
    const bad = [daysAgo(12), daysAgo(10)]
    ADAPTER_FACTORIES.github = (() => ({
      pull: async () => [],
      pullWithAssertions: async (w: { startDate: string }) => ({
        lines: [],
        assertions: { enterpriseRef: 'ent-bf', asserted: new Map(), failed: bad.includes(w.startDate) ? 3 : 0 } satisfies LoginDayAssertions,
      }),
    })) as unknown as typeof realGithub
    await t.client`
      INSERT INTO reconciliation_backfill_request (provider, target_kind, external_ref, display_name, start_date, end_date)
      VALUES ('github', 'enterprise', 'ent-bf', 'BF Ent', ${daysAgo(13)}::date, ${daysAgo(9)}::date)`
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let res = await runReconciliationBackfill(t.db, { budgetMs: 0, billingClient: noBill })
    for (let i = 0; i < 6 && res.status === 'running'; i++) res = await runReconciliationBackfill(t.db, { budgetMs: 0, billingClient: noBill })
    warn.mockRestore()
    expect(res).toMatchObject({ status: 'failed', unasserted: 6 })
    const [row] = await t.client<{ error: string }[]>`SELECT error FROM reconciliation_backfill_request WHERE external_ref = 'ent-bf'`
    expect(row!.error).toContain(`GitHub did not return 2 days whole: ${bad.join(', ')}. `)
  })

  it('15. a clean backfill runs the transform over its window and succeeds', async () => {
    const day = daysAgo(40)
    injectAdapter(day, '34.00')
    await enqueueDay(day)
    const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: noBill })
    expect(res.status).toBe('succeeded')
    expect(res.unasserted).toBe(0)
    const facts = await t.client<{ usd: string }[]>`
      SELECT cost_usd::text AS usd FROM provider_usage_fact
       WHERE source = ${sourceForGithubEnterprise('ent-bf')} AND date = ${day}::date AND cost_usd IS NOT NULL`
    expect(facts.map((f) => Number(f.usd))).toEqual([34])
    const reasons = await t.client<{ model_gap_reason: string | null }[]>`
      SELECT model_gap_reason FROM unaccounted_usage WHERE teammate_id = ${targetTeammateId}::uuid AND day = ${day}::date`
    expect(reasons.map((r) => r.model_gap_reason)).toEqual(['provider-day-grain'])
  })

  it('17. an open month three months back gets the split a fresh pool-worker run gives it', async () => {
    const month = monthStartAgo(3)
    const day = `${month.slice(0, 8)}10`
    injectAdapter(day, '34.00')
    await enqueueDay(day)
    expect(await split(month)).toEqual([])
    const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: overageBill })
    expect(res.status).toBe('succeeded')
    expect(res.monthsRecomputed).toEqual([month])
    const afterBackfill = await split(month)
    expect(afterBackfill.length).toBeGreaterThan(0)
    await runCopilotPoolBill(t.db, { enterpriseId: entReconciledId, explicitMonths: [month], clientOverride: overageBill })
    expect(await split(month)).toEqual(afterBackfill)
  })

  it('17. a recorded month is recomputed too: its record stays as recorded and the live split moves', async () => {
    const month = monthStartAgo(3)
    const day = `${month.slice(0, 8)}10`
    await runCopilotPoolBill(t.db, { enterpriseId: entReconciledId, explicitMonths: [month], clientOverride: overageBill })
    expect((await split(month)).map((r) => r.cou)).toEqual([null])
    await t.db.transaction((tx) => closeReportingSnapshot(tx, { periodMonth: month, actorTeammateId: finopsId }))
    const recordBefore = await recordOf(month)

    injectAdapter(day, '34.00')
    await enqueueDay(day)
    const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: overageBill })
    expect(res.status).toBe('succeeded')
    expect(res.monthsRecomputed).toEqual([month])
    const afterBackfill = await split(month)
    expect(afterBackfill.map((r) => [r.cou, Number(r.allocated)])).toEqual([[ouId, 50]])
    expect(await recordOf(month)).toEqual(recordBefore)
    await runCopilotPoolBill(t.db, { enterpriseId: entReconciledId, explicitMonths: [month], clientOverride: overageBill })
    expect(await split(month)).toEqual(afterBackfill)
  })

  it('17. a recompute that fails keeps its months owed, and the next request of the enterprise recomputes them', async () => {
    const owedMonth = monthStartAgo(3)
    injectAdapter(`${owedMonth.slice(0, 8)}10`, '34.00')
    await enqueueDay(`${owedMonth.slice(0, 8)}10`)
    const down: BillingReportClient = { getEnterpriseBillingUsage: async () => { throw new Error('billing report unavailable') } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failed = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: down })
    warn.mockRestore()
    expect(failed.status).toBe('failed')
    expect(await split(owedMonth)).toEqual([])

    const nextMonth = monthStartAgo(2)
    injectAdapter(`${nextMonth.slice(0, 8)}10`, '12.00')
    await enqueueDay(`${nextMonth.slice(0, 8)}10`)
    const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: overageBill })
    expect(res.status).toBe('succeeded')
    expect(res.monthsRecomputed).toEqual([owedMonth, nextMonth])
    expect((await split(owedMonth)).length).toBeGreaterThan(0)
    const owedLeft = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM reconciliation_backfill_request WHERE changed_months <> '{}'`
    expect(Number(owedLeft[0]!.n)).toBe(0)
  })

  it('17. an enterprise with no pooled bill has no split to recompute, and the backfill still succeeds', async () => {
    const month = monthStartAgo(3)
    injectAdapter(`${month.slice(0, 8)}10`, '34.00')
    await enqueueDay(`${month.slice(0, 8)}10`)
    await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'indicative' WHERE id = ${entReconciledId}::uuid`
    try {
      const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: overageBill })
      expect(res.status).toBe('succeeded')
      expect(res.monthsRecomputed).toEqual([])
    } finally {
      await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'reconciled' WHERE id = ${entReconciledId}::uuid`
    }
  })

  it('17. a month that starts below the archive floor is left to the pool worker, which refuses it, and is not reported as recomputed', async () => {
    const month = monthStartAgo(3)
    await t.client`INSERT INTO provider_usage_archive_state (id, archived_through) VALUES ('singleton', ${`${month.slice(0, 8)}15`}::date)
      ON CONFLICT (id) DO UPDATE SET archived_through = EXCLUDED.archived_through`
    try {
      injectAdapter(`${month.slice(0, 8)}20`, '34.00')
      await enqueueDay(`${month.slice(0, 8)}20`)
      const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: overageBill })
      expect(res.status).toBe('succeeded')
      expect(res.monthsRecomputed).toEqual([])
      expect(await split(month)).toEqual([])
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })

  it('17. a backfill that changes nothing recomputes nothing', async () => {
    const month = monthStartAgo(3)
    const day = `${month.slice(0, 8)}10`
    injectAdapter(day, '34.00')
    await enqueueDay(day)
    expect((await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: overageBill })).monthsRecomputed).toEqual([month])
    await t.client`DELETE FROM copilot_overage_allocation WHERE provider_enterprise_id = ${entReconciledId}::uuid`
    await enqueueDay(day)
    const res = await runReconciliationBackfill(t.db, { budgetMs: BIG, billingClient: overageBill })
    expect(res.status).toBe('succeeded')
    expect(res.monthsRecomputed).toEqual([])
    expect(await split(month)).toEqual([])
  })
})
