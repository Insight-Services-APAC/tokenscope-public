// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import projectHandler from '../../../server/api/v1/me/projects/[code]/index.get'
import teamExportHandler from '../../../server/api/v1/me/projects/[code]/team/export.get'
import summaryHandler from '../../../server/api/v1/me/projects/summary.get'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let devId = ''
let mateId = ''
let outsiderId = ''
let projectId = ''

const PROJECT_CODE = 'WIN-1'
const INSTANCE = randomUUID()
const ANCHOR = new Date(Date.now() - 60_000)

function ev(
  teammateId: string,
  url: string,
  routerParams: Record<string, string> = {},
  clockAt?: string,
) {
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: {
      params: routerParams,
      ...(clockAt ? { serverClock: resolveServerClock(new Date(clockAt)) } : {}),
    },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, cookie: '' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  const session = {
    teammateId,
    email: 'win@x.test',
    displayName: 'Win',
    role: 'developer',
    regionId,
    orgPath: 'win',
    issuedAt: new Date().toISOString(),
  } as unknown as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof projectHandler>[0]
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [r] = await t.db.insert(schema.region).values({ code: 'win', displayName: 'Win' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'win', code: 'win', displayName: 'Win', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = bu!.id
  const mkTeammate = async (oid: string, email: string) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email, regionId, orgUnitId })
      .returning()
    return tm!.id
  }
  devId = await mkTeammate('oid-win-dev', 'win.dev@x.test')
  mateId = await mkTeammate('oid-win-mate', 'win.mate@x.test')
  outsiderId = await mkTeammate('oid-win-out', 'win.out@x.test')

  const [proj] = await t.db
    .insert(schema.project)
    .values({
      code: PROJECT_CODE,
      codeHash: 'h-win-1',
      displayName: 'Win One',
      type: 'billable',
      regionId,
      costOwningUnitId: orgUnitId,
    })
    .returning()
  projectId = proj!.id
  for (const teammateId of [devId, mateId]) {
    await t.db.insert(schema.projectAssignment).values({
      projectId,
      teammateId,
      effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    })
  }

  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-win-dev',
    teammateId: devId,
    projectCodeHash: 'h-win-1',
    rawProjectCode: PROJECT_CODE,
    tool: 'claude-code',
    sessionTokenHash: `tok-win-${INSTANCE}`,
    tsStart: new Date('2026-05-01T00:00:00Z'),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })

  const otel = (
    teammateId: string,
    tsEvent: Date,
    model: string,
    costUsd: string,
    tokens: number,
    projId: string | null = projectId,
  ) =>
    t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: `conv-win-${randomUUID().slice(0, 8)}`,
      teammateId,
      projectId: projId,
      regionId,
      orgUnitId,
      costOwningUnitId: projId ? orgUnitId : null,
      tool: 'claude-code',
      model,
      tokenType: 'output',
      tokens: BigInt(tokens),
      costUsd,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent,
      sourceRunId: randomUUID(),
    })

  await otel(devId, new Date('2026-05-10T10:00:00Z'), 'claude-fable-5', '8.000000', 800)
  await otel(devId, new Date('2026-06-20T10:00:00Z'), 'claude-fable-5', '12.000000', 1200)
  await otel(devId, new Date('2026-07-05T10:00:00Z'), 'claude-haiku-4-5', '10.000000', 1000)

  const shadowInstance = randomUUID()
  const [shadowTm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'provisional:win-shadow',
      email: 'win.shadow@x.test',
      regionId,
      orgUnitId,
      provisional: true,
    })
    .returning()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: shadowInstance,
    principalOid: 'p-win-shadow',
    teammateId: shadowTm!.id,
    projectCodeHash: 'h-win-1',
    rawProjectCode: PROJECT_CODE,
    tool: 'claude-code',
    sessionTokenHash: `tok-win-${shadowInstance}`,
    tsStart: new Date('2026-05-01T00:00:00Z'),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
    identityState: 'provisional',
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId: shadowInstance,
    claudeSessionId: 'conv-win-shadow',
    teammateId: shadowTm!.id,
    projectId,
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
    tool: 'claude-code',
    model: 'claude-shadow-9',
    tokenType: 'output',
    tokens: 2000n,
    costUsd: '20.000000',
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date('2026-06-20T11:00:00Z'),
    sourceRunId: randomUUID(),
    identityState: 'provisional',
  })
  await otel(devId, ANCHOR, 'claude-fable-5', '5.000000', 500)
  await otel(mateId, ANCHOR, 'claude-fable-5', '3.000000', 300)
  await otel(devId, ANCHOR, 'claude-fable-5', '2.000000', 200, null)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

interface ProjectPayload {
  budget: { window_cost_usd: string }
  window: {
    is_month: boolean
    month: string | null
    from: string
    to: string
    days_elapsed: number
    days_in_window: number
  }
  hero: {
    active_members: number
    assigned_members: number
    deltas: {
      empty_reason: string | null
      spend_pct: number | null
      burn_pct: number | null
      active_members_abs: number | null
      untagged_pct: number | null
    }
  }
  team: { members: Array<{ cost_usd: string }> }
  untagged_pressure: { conversations: number; cost_usd: string }
  providerStates: Array<{ vendor: string }>
  mix: { by_model: unknown; by_token_type?: unknown }
  series_by_model: unknown
  burn: {
    window_days: number
    from: string
    settled_to: string
    to: string
    series_by_model: Array<{ day: string; model: string; cost_usd: string }>
    advisory_cost_usd: string | null
    advisory_uncovered_days: number
    advisory_basis: string
  }
  cache?: unknown
  fidelity?: unknown
  window_days?: unknown
  series?: unknown
}

const getProject = (url: string, teammateId = devId, clockAt?: string) =>
  projectHandler(
    ev(teammateId, url, { code: PROJECT_CODE }, clockAt),
  ) as unknown as Promise<ProjectPayload>

const BURN_CLOCK = '2026-06-25T09:00:00Z'

describe('/me/projects/{code} — the window vocabulary (T21)', () => {
  it('?month= drives the headline, the window operands and the MoM deltas', async () => {
    const p = await getProject('/x?month=2026-06')
    expect(p.budget.window_cost_usd).toBe('12.00')
    expect(p.window).toMatchObject({
      is_month: true,
      month: '2026-06',
      from: '2026-06-01',
      to: '2026-06-30',
      days_elapsed: 30,
      days_in_window: 30,
    })
    expect(p.hero.deltas.empty_reason).toBeNull()
    expect(p.hero.deltas.spend_pct).toBeCloseTo(0.5, 4)
    expect(p.hero.deltas.burn_pct).toBeCloseTo(0.5, 4)
    expect(p.hero.deltas.active_members_abs).toBe(0)
    expect(p.hero.deltas.untagged_pct).toBeNull()
    expect(p.team.members).toHaveLength(1)
    expect(p.team.members[0].cost_usd).toBe('12.00')
  })

  it('a custom range windows the figures and withholds deltas with the NAMED reason', async () => {
    const p = await getProject('/x?from=2026-06-01&to=2026-06-30')
    expect(p.budget.window_cost_usd).toBe('12.00')
    expect(p.window.is_month).toBe(false)
    expect(p.hero.deltas.empty_reason).toBe('no month-on-month for a custom range')
    expect(p.hero.deltas.spend_pct).toBeNull()
  })

  it('no params → the current month (the pre-window default, unchanged)', async () => {
    const p = await getProject('/x')
    expect(p.budget.window_cost_usd).toBe('8.00')
    expect(p.hero.active_members).toBe(2)
    expect(p.hero.assigned_members).toBe(2)
    expect(p.untagged_pressure.conversations).toBe(1)
    expect(p.untagged_pressure.cost_usd).toBe('2.00')
    expect(p.providerStates.map((s: { vendor: string }) => s.vendor).sort()).toEqual([
      'anthropic',
      'github',
      'usage',
    ])
  })
})

describe('/me/projects/{code} — the windowed model rows (T22, r1-H9)', () => {
  it('changing ?month= changes both the hero headline AND the model rows', async () => {
    const june = await getProject('/x?month=2026-06')
    const july = await getProject('/x?month=2026-07')
    expect(june.budget.window_cost_usd).toBe('12.00')
    expect(july.budget.window_cost_usd).toBe('10.00')
    expect(june.mix.by_model).toEqual([
      { key: 'claude-fable-5', label: 'claude-fable-5', cost_usd: '12.00', tokens: 1200, gap_reason: null },
    ])
    expect(july.mix.by_model).toEqual([
      { key: 'claude-haiku-4-5', label: 'claude-haiku-4-5', cost_usd: '10.00', tokens: 1000, gap_reason: null },
    ])
    expect(june.series_by_model).toEqual([
      { day: '2026-06-20', model: 'claude-fable-5', cost_usd: '12.00' },
    ])
  })

  it('the mix AND the daily stack foot to the headline — provisional spend is on neither', async () => {
    const june = await getProject('/x?month=2026-06')
    const headline = Number(june.budget.window_cost_usd)
    expect(headline).toBeCloseTo(12, 6)

    const mix = june.mix.by_model as Array<{ label: string; cost_usd: string }>
    expect(mix.reduce((a, m) => a + Number(m.cost_usd), 0)).toBeCloseTo(headline, 6)
    expect(mix.map((m) => m.label)).not.toContain('claude-shadow-9')

    const series = june.series_by_model as Array<{ model: string; cost_usd: string }>
    expect(series.reduce((a, d) => a + Number(d.cost_usd), 0)).toBeCloseTo(headline, 6)
    expect(series.map((d) => d.model)).not.toContain('claude-shadow-9')

    const coverage = (june as unknown as { lane_coverage: Record<string, unknown> }).lane_coverage
    expect(coverage).not.toHaveProperty('provisional_withheld_usd')
    const [base] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage
       WHERE model = 'claude-shadow-9' AND identity_state = 'provisional'
         AND ts_event >= '2026-06-01T00:00:00Z'::timestamptz
         AND ts_event <  '2026-07-01T00:00:00Z'::timestamptz`
    expect(Number(base!.usd)).toBeCloseTo(20, 6)
    expect(coverage.assigned_usd).toBe('0.00')
    expect(coverage.assigned_people).toBe(0)
  })

  it('the retired token-lane/cache legs are ABSENT (D41 — pinned, not just unrendered)', async () => {
    const p = await getProject('/x?month=2026-06')
    expect(p.mix.by_token_type).toBeUndefined()
    expect(p.cache).toBeUndefined()
    expect(p.fidelity).toBeUndefined()
    expect(p.window_days).toBeUndefined()
    expect(p.series).toBeUndefined()
  })
})

describe('/me/projects/{code} — the burn card owns its own window (T28)', () => {
  it('trails 30 days from the SETTLED edge, independent of the page window', async () => {
    const p = await getProject('/x?month=2026-05', devId, BURN_CLOCK)
    expect(p.budget.window_cost_usd).toBe('8.00')
    expect(p.window.month).toBe('2026-05')

    expect(p.burn.window_days).toBe(30)
    expect(p.burn.from).toBe('2026-05-26')
    expect(p.burn.to).toBe('2026-06-25')
    expect(p.burn.settled_to).toBe('2026-06-24')
    const settledSpan =
      (Date.parse(`${p.burn.settled_to}T00:00:00Z`) - Date.parse(`${p.burn.from}T00:00:00Z`)) /
        86_400_000 +
      1
    expect(settledSpan).toBe(p.burn.window_days)
    const days = p.burn.series_by_model.map((r) => r.day)
    expect(days).toContain('2026-06-20')
    expect(days).not.toContain('2026-05-10')
    expect(p.burn.series_by_model.map((r) => r.model)).not.toContain('claude-shadow-9')
  })

  it('90 widens ONLY the burn block; every other figure stays on the page window', async () => {
    const p = await getProject('/x?month=2026-05&window=90', devId, BURN_CLOCK)
    expect(p.burn.window_days).toBe(90)
    expect(p.burn.from).toBe('2026-03-27')
    const days = p.burn.series_by_model.map((r) => r.day).sort()
    expect(days).toContain('2026-05-10')
    expect(days).toContain('2026-06-20')
    expect(p.budget.window_cost_usd).toBe('8.00')
    expect(p.window).toMatchObject({ month: '2026-05', from: '2026-05-01', to: '2026-05-31' })
  })

  it('defaults to 30 and refuses a window it does not serve', async () => {
    expect((await getProject('/x', devId, BURN_CLOCK)).burn.window_days).toBe(30)
    await expect(getProject('/x?window=45', devId, BURN_CLOCK)).rejects.toThrow()
  })
})

describe('/me/projects/{code} — advisory spend, over the burn window (T27)', () => {
  it('ships NULL, not "0.00", when the aggregate holds nothing for the window', async () => {
    const p = await getProject('/x?month=2026-05', devId, BURN_CLOCK)
    expect(p.burn.advisory_cost_usd).toBeNull()
    expect(p.burn.series_by_model.length).toBeGreaterThan(0)
  })

  it('names the population it sums over — which is NOT the chart’s', async () => {
    const p = await getProject('/x?month=2026-05', devId, BURN_CLOCK)
    expect(p.burn.advisory_basis).toBe('otel-aggregate-all-identities')
  })

  it('reports the advisory total for the trailing window, not the page window', async () => {
    const cell = (periodStart: string, advisory: string) =>
      t.db.insert(schema.attributionAggregate).values({
        scopeType: 'project',
        scopeId: projectId,
        periodStart: new Date(periodStart),
        periodEnd: new Date(Date.parse(periodStart) + 86_400_000),
        periodKind: 'day',
        model: 'claude-fable-5',
        tokenType: 'output',
        totalTokens: 100n,
        totalCostUsd: '9.000000',
        advisoryCostUsd: advisory,
        recordCount: 1,
      })
    await cell('2026-06-20T00:00:00Z', '3.500000')
    await cell('2026-05-10T00:00:00Z', '99.000000')

    const p = await getProject('/x?month=2026-05', devId, BURN_CLOCK)
    expect(p.burn.advisory_cost_usd).toBe('3.50')

    const wide = await getProject('/x?month=2026-05&window=90', devId, BURN_CLOCK)
    expect(wide.burn.advisory_cost_usd).toBe('102.50')
  })

  it('counts the window’s spending days the rollup has NOT covered', async () => {
    const cell = (periodStart: string, advisory: string) =>
      t.db.insert(schema.attributionAggregate).values({
        scopeType: 'project',
        scopeId: projectId,
        periodStart: new Date(periodStart),
        periodEnd: new Date(Date.parse(periodStart) + 86_400_000),
        periodKind: 'day',
        model: 'claude-haiku-4-5',
        tokenType: 'output',
        totalTokens: 100n,
        totalCostUsd: '9.000000',
        advisoryCostUsd: advisory,
        recordCount: 1,
      })

    const covered = await getProject('/x?month=2026-05', devId, BURN_CLOCK)
    expect(covered.burn.series_by_model.map((r) => r.day)).toEqual(['2026-06-20'])
    expect(covered.burn.advisory_uncovered_days).toBe(0)

    await t.client`DELETE FROM attribution_aggregate
                   WHERE scope_id = ${projectId}::uuid
                     AND period_start = '2026-06-20T00:00:00Z'::timestamptz`
    await cell('2026-06-01T00:00:00Z', '1.000000')

    const partial = await getProject('/x?month=2026-05', devId, BURN_CLOCK)
    expect(partial.burn.advisory_cost_usd).toBe('1.00')
    expect(partial.burn.advisory_uncovered_days).toBe(1)
  })
})

describe('/me/projects/{code}/team/export — membership-gated CSV (T23)', () => {
  it('a member gets the windowed named-row CSV with shares', async () => {
    const csv = (await teamExportHandler(
      ev(devId, '/x?month=2026-06', { code: PROJECT_CODE }) as unknown as Parameters<
        typeof teamExportHandler
      >[0],
    )) as string
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe(
      'member,email,cost_usd,tokens,active_days,cost_per_active_day,share_pct,last_activity',
    )
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('win.dev@x.test')
    expect(lines[1]).toContain('12.00')
    expect(lines[1]).toContain('100.0')
  })

  it('a non-member export attempt 404s with the not-found shape (no probing oracle)', async () => {
    await expect(
      teamExportHandler(
        ev(outsiderId, '/x?month=2026-06', { code: PROJECT_CODE }) as unknown as Parameters<
          typeof teamExportHandler
        >[0],
      ),
    ).rejects.toMatchObject({ statusCode: 404 })
  })
})

interface SummaryPayload {
  projects: Array<{
    code: string
    mtd_cost_usd: string
    allocation_usd: string
    mine_mtd_usd: string
    spark: Array<{ day: string; cost_usd: string }>
  }>
  untagged_usd: string
}

describe('/me/projects/summary?period=last (#595)', () => {
  const last = (who: string, clockAt: string) =>
    summaryHandler(ev(who, '/x?period=last', {}, clockAt) as unknown as Parameters<typeof summaryHandler>[0]) as unknown as Promise<
      SummaryPayload & { untagged_usd: string | null; period: { month: string; last_day: string; days_in_month: number } }
    >

  it('shows the whole previous month, equal to the project page set to that month', async () => {
    const s = await last(devId, '2026-07-10T12:00:00Z')
    expect(s.period).toEqual({ kind: 'last', month: '2026-06', last_day: '2026-06-30', days_in_month: 30 })
    const page = await getProject('/x?month=2026-06')
    expect(s.projects[0]!.mtd_cost_usd).toBe(page.budget.window_cost_usd)
    expect(s.projects[0]!.mtd_cost_usd).toBe('12.00')
  })

  it('has no worklist pull-through, because that is a fact about this month', async () => {
    const s = await last(devId, '2026-07-10T12:00:00Z')
    expect(s.untagged_usd).toBeNull()
  })

  it('reads the budget at the month\'s last instant, including a top-up that has since expired', async () => {
    const [audit] = await t.db
      .insert(schema.auditEvent)
      .values({ eventType: 'allocation-created', actorSystem: 'test', payload: {} })
      .returning()
    await t.db.insert(schema.allocation).values({
      scopeType: 'project',
      scopeId: projectId,
      teammateId: null,
      budgetUsd: '75.00',
      effective: '[2026-06-01T00:00:00Z,2026-07-01T00:00:00Z)',
      allocationKind: 'top-up',
      auditEventId: audit!.id,
    })
    const s = await last(devId, '2026-07-10T12:00:00Z')
    expect(Number(s.projects[0]!.allocation_usd)).toBe(75)
  })

  it('folds a project whose last day came before the month: an end at 1 Jun 00:00 ended on 31 May, before June', async () => {
    const folded = async (end: string) => {
      await t.db.execute(sql`UPDATE project SET end_date = ${end}::timestamptz WHERE id = ${projectId}::uuid`)
      const s = await last(devId, '2026-07-10T12:00:00Z')
      return (s.projects[0] as unknown as { ended: boolean; ended_before_period?: boolean }).ended_before_period
    }
    try {
      expect(await folded('2026-06-01T00:00:00Z')).toBe(true)
      expect(await folded('2026-06-02T00:00:00Z')).toBe(false)
    } finally {
      await t.db.execute(sql`UPDATE project SET end_date = NULL WHERE id = ${projectId}::uuid`)
    }
  })

  it('refuses a period it does not serve', async () => {
    await expect(
      summaryHandler(ev(devId, '/x?period=q3') as unknown as Parameters<typeof summaryHandler>[0]),
    ).rejects.toMatchObject({ statusCode: 400, data: { detail: expect.stringContaining('period') } })
  })
})

describe('/me/projects/summary — the list-band operands (T20)', () => {
  it('cards carry mine_mtd_usd + spark on the card’s own lane, and the caller’s untagged_usd', async () => {
    const s = (await summaryHandler(
      ev(devId, '/x') as unknown as Parameters<typeof summaryHandler>[0],
    )) as unknown as SummaryPayload
    expect(s.projects).toHaveLength(1)
    const card = s.projects[0]
    expect(card.code).toBe(PROJECT_CODE)
    expect(card.mtd_cost_usd).toBe('8.00')
    expect(card.mine_mtd_usd).toBe('5.00')
    const anchorDay = ANCHOR.toISOString().slice(0, 10)
    expect(card.spark).toEqual([{ day: anchorDay, cost_usd: '8.00' }])
    expect(s.untagged_usd).toBe('2.00')
  })

  it('the other member’s summary shows THEIR slice — mine is per-caller, not per-card-copy', async () => {
    const s = (await summaryHandler(
      ev(mateId, '/x') as unknown as Parameters<typeof summaryHandler>[0],
    )) as unknown as SummaryPayload
    expect(s.projects[0].mtd_cost_usd).toBe('8.00')
    expect(s.projects[0].mine_mtd_usd).toBe('3.00')
    expect(s.untagged_usd).toBe('0.00')
  })
})

describe('/me/projects/{code}: the budget of the chosen period (#1208)', () => {
  const allocationOf = async (url: string) =>
    Number(((await getProject(url)) as unknown as { budget: { allocation_usd: string } }).budget.allocation_usd)

  it("a past month reads that month's budget, and a range over two months adds both", async () => {
    const [audit] = await t.db
      .insert(schema.auditEvent)
      .values({ eventType: 'allocation-created', actorSystem: 'test', payload: {} })
      .returning()
    const pool = (budgetUsd: string, effective: string, allocationKind: 'baseline' | 'top-up') =>
      ({ scopeType: 'project' as const, scopeId: projectId, teammateId: null, budgetUsd, effective, allocationKind, auditEventId: audit!.id })
    await t.db.insert(schema.allocation).values([
      pool('40.00', '[2026-03-01T00:00:00Z,2026-04-01T00:00:00Z)', 'baseline'),
      pool('60.00', '[2026-04-01T00:00:00Z,2026-05-01T00:00:00Z)', 'baseline'),
      pool('15.00', '[2026-04-03T00:00:00Z,2026-04-10T00:00:00Z)', 'top-up'),
    ])
    expect(await allocationOf('/x?month=2026-03')).toBe(40)
    expect(await allocationOf('/x?month=2026-04')).toBe(75)
    expect(await allocationOf('/x?from=2026-03-15&to=2026-04-05')).toBe(115)
  })
})
