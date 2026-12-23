// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import usageHandler from '../../../server/api/v1/me/usage.get'
import toolHandler from '../../../server/api/v1/me/usage/tool.get'
import { getMyUsage } from '../../../server/utils/me-queries'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let devId = ''
let otherId = ''
let p1Id = ''
let p2Id = ''

function ev(query: string) {
  const path = `/api/v1/me/usage?${query}`
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const e = {
    method: 'GET',
    path,
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url: path,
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
    teammateId: devId,
    email: 'muw@x.test',
    displayName: 'Muw',
    role: 'developer',
    regionId,
    orgPath: 'muw',
    issuedAt: new Date().toISOString(),
  } as unknown as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof usageHandler>[0]
}

const instanceByTeammate = new Map<string, string>()

async function otel(
  tmId: string,
  over: { projectId?: string | null; model?: string; costUsd: string; tsEvent: string },
): Promise<void> {
  let instanceId = instanceByTeammate.get(tmId)
  if (!instanceId) {
    instanceId = randomUUID()
    await t.db.insert(schema.instanceAttestation).values({
      instanceId,
      principalOid: `oid-${tmId}`,
      teammateId: tmId,
      projectCodeHash: 'h-muw',
      rawProjectCode: 'MUW',
      tool: 'claude-code',
      tsStart: new Date('2026-05-01T00:00:00.000Z'),
      regionId,
      orgUnitId,
    })
    instanceByTeammate.set(tmId, instanceId)
  }
  await t.db.insert(schema.attributionRecord).values({
    instanceId,
    claudeSessionId: randomUUID(),
    teammateId: tmId,
    projectId: over.projectId ?? null,
    regionId,
    orgUnitId,
    tool: 'claude-code',
    model: over.model ?? 'claude-opus-5',
    tokenType: 'output',
    tokens: 1000n,
    costUsd: over.costUsd,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(over.tsEvent),
    sourceRunId: randomUUID(),
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [r] = await t.db.insert(schema.region).values({ code: 'muw', displayName: 'MUW' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'muw', code: 'muw-bu', displayName: 'MUW', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = bu!.id
  const mk = async (email: string) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-${email}`, email, regionId, orgUnitId })
      .returning()
    return tm!.id
  }
  devId = await mk('muw@x.test')
  otherId = await mk('muw-other@x.test')

  const mkProject = async (code: string) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({
        code,
        codeHash: `h-${code}`,
        displayName: code,
        type: 'billable',
        regionId,
        costOwningUnitId: orgUnitId,
      })
      .returning()
    return p!.id
  }
  p1Id = await mkProject('MUW-BUDGETED')
  p2Id = await mkProject('MUW-NOBUDGET')
  await t.db.insert(schema.projectAssignment).values({
    projectId: p1Id,
    teammateId: devId,
    effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
  })
  const [evt] = await t.db
    .insert(schema.auditEvent)
    .values({
      eventType: 'allocation-created',
      subjectKind: 'project',
      subjectId: p1Id,
      payload: { initial: true },
    })
    .returning({ id: schema.auditEvent.id })
  await t.db.insert(schema.allocation).values({
    scopeType: 'project',
    scopeId: p1Id,
    allocationKind: 'baseline',
    budgetUsd: '100.00',
    effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    auditEventId: evt!.id,
  })

  await otel(devId, { projectId: p1Id, costUsd: '10.00', tsEvent: '2026-07-10T10:00:00.000Z' })
  await otel(devId, {
    projectId: p2Id,
    model: 'claude-sonnet-5',
    costUsd: '5.00',
    tsEvent: '2026-07-12T10:00:00.000Z',
  })
  await otel(devId, { projectId: null, costUsd: '3.00', tsEvent: '2026-07-20T10:00:00.000Z' })
  await otel(otherId, { projectId: p1Id, costUsd: '115.00', tsEvent: '2026-07-11T10:00:00.000Z' })

  await otel(devId, { projectId: p1Id, costUsd: '9.00', tsEvent: '2026-06-05T10:00:00.000Z' })

  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type, context_window, cost_usd)
    VALUES
      ('test', 'anthropic', ${devId}::uuid, '2026-07-10'::date, 'claude-code', 'claude-opus-5', 'tokens', '0-200k', 6.00),
      ('test', 'anthropic', ${devId}::uuid, '2026-07-11'::date, 'claude-code', 'claude-opus-5', 'tokens', '200k+', 2.00)`
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, input_tokens, output_tokens, web_search_requests)
    VALUES
      ('test', 'anthropic', ${devId}::uuid, '2026-07-10'::date, 'claude-code', 'claude-opus-5', 900, 100, 7)`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload legs are asserted shape-by-shape below
type Payload = Record<string, any>

describe('/me/usage — window resolution (T13 server half)', () => {
  it('?month= resolves the calendar month and echoes it on hero_tiles.window', async () => {
    const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
    expect(p.hero_tiles.window).toMatchObject({
      from: '2026-07-01',
      to: '2026-07-31',
      is_month: true,
      month: '2026-07',
      days_in_month: 31,
      days_elapsed: 31,
    })
  })

  it('says whether the sparks end on a still-filling day', async () => {
    const past = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
    expect(past.hero_tiles.window.spark_partial).toBe(false)
    const current = (await usageHandler(ev('window=30'))) as Payload
    expect(current.hero_tiles.window.is_month).toBe(true)
    expect(current.hero_tiles.window.spark_partial).toBe(true)
  })

  it('?from&to resolves the custom range (is_month false, no month key)', async () => {
    const p = (await usageHandler(ev('window=30&from=2026-07-10&to=2026-07-12'))) as Payload
    expect(p.hero_tiles.window).toMatchObject({
      from: '2026-07-10',
      to: '2026-07-12',
      is_month: false,
      month: null,
      days_elapsed: null,
      days_in_month: null,
    })
  })

  it('a partial range and a malformed month are 400s, not silent defaults', async () => {
    await expect(usageHandler(ev('window=30&from=2026-07-10'))).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(usageHandler(ev('window=30&month=2026-13'))).rejects.toMatchObject({
      statusCode: 400,
    })
  })
})

describe('/me/usage — hero tiles (T14 server half)', () => {
  it('four usage-lane tiles with same-elapsed MoM deltas on the data frontier', async () => {
    const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
    const tiles = p.hero_tiles.tiles as Payload[]
    expect(tiles.map((x) => x.key)).toEqual(['attributed', 'budgeted', 'quota', 'active_days'])

    const [attributed, budgeted, quota, activeDays] = tiles as [Payload, Payload, Payload, Payload]
    expect(attributed.value_usd).toBe('18.00')
    expect(attributed.delta_pct).toBeCloseTo(1, 4)
    expect(attributed.delta_empty_reason).toBeNull()

    expect(budgeted.value_usd).toBe('10.00')
    expect(budgeted.no_budget_usd).toBe('5.00')
    expect(budgeted.untagged_usd).toBe('3.00')
    expect(budgeted.delta_pct).toBeCloseTo((10 - 9) / 9, 4)

    expect(quota.quota_basis).toBe('not-current-month')

    expect(activeDays.count).toBe(3)
    expect(activeDays.days_so_far).toBe(31)
    expect(activeDays.delta_abs).toBe(2)
    expect(activeDays.spark).toHaveLength(31)
  })

  it('a custom range withholds every delta with the NAMED reason', async () => {
    const p = (await usageHandler(ev('window=30&from=2026-07-10&to=2026-07-12'))) as Payload
    const tiles = p.hero_tiles.tiles as Payload[]
    expect((tiles[0] as Payload).value_usd).toBe('15.00')
    for (const tile of tiles) {
      if (tile.key === 'quota') {
        expect(tile.quota_basis).toBe('custom-range')
        continue
      }
      expect(tile.delta_pct ?? tile.delta_abs ?? null).toBeNull()
      expect(tile.delta_empty_reason).toBe('month-on-month shows only under a month window')
    }
  })

  it('the chargeback lane leads with Chargeable and keeps four tiles (T15)', async () => {
    const p = (await usageHandler(ev('window=30&month=2026-07&lane=chargeback'))) as Payload
    const tiles = p.hero_tiles.tiles as Payload[]
    expect(tiles.map((x) => x.key)).toEqual(['chargeable', 'attributed', 'quota', 'active_days'])
    expect((tiles[0] as Payload).value_usd).toBe('0.00')
    expect((tiles[1] as Payload).value_usd).toBe('18.00')
  })
})

describe('/me/usage — Where it went (T17 server half)', () => {
  it('rows foot to the window total, and the budget operands are the PROJECT’s', async () => {
    const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
    const w = p.where_it_went as Payload
    expect(w.total_usd).toBe('18.00')
    expect(w.untagged_usd).toBe('3.00')

    const rows = w.rows as Payload[]
    const mineSum = rows.reduce((a, r) => a + Number(r.mine_usd), 0)
    expect(mineSum + Number(w.untagged_usd)).toBeCloseTo(Number(w.total_usd), 6)

    const p1 = rows.find((r) => r.code === 'MUW-BUDGETED')!
    expect(p1.mine_usd).toBe('10.00')
    expect(p1.project_total_usd).toBe('125.00')
    expect(p1.allocation_usd).toBe('100.00')
    expect(p1.is_member).toBe(true)

    const p2 = rows.find((r) => r.code === 'MUW-NOBUDGET')!
    expect(p2.mine_usd).toBe('5.00')
    expect(p2.allocation_usd).toBeNull()
    expect(p2.is_member).toBe(false)
  })

  async function seedNoProjectStates() {
    await otel(devId, { projectId: null, costUsd: '7.00', tsEvent: '2026-07-21T10:00:00.000Z' })
    await t.db.execute(sql`
      UPDATE attribution_record SET activity = 'Research', claude_session_id = 'mu-activity'
       WHERE teammate_id = ${devId}::uuid
         AND ts_event = '2026-07-21T10:00:00.000Z'::timestamptz`)
    await otel(devId, { projectId: null, costUsd: '5.00', tsEvent: '2026-07-22T10:00:00.000Z' })
    await t.db.execute(sql`
      UPDATE attribution_record SET claude_session_id = 'mu-dismissed'
       WHERE teammate_id = ${devId}::uuid
         AND ts_event = '2026-07-22T10:00:00.000Z'::timestamptz`)
    await t.db.execute(sql`
      INSERT INTO session_assignment (claude_session_id, teammate_id, dismissed_at)
      VALUES ('mu-dismissed', ${devId}::uuid, now())`)
    await t.db.execute(sql`
      INSERT INTO actual_spend
        (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${devId}::uuid, '2026-07-23'::date, 'claude-ai', 0, 0, 20, 'anthropic-analytics-api', false)`)
  }
  async function clearNoProjectStates() {
    await t.db.execute(sql`
      DELETE FROM attribution_record
       WHERE teammate_id = ${devId}::uuid AND claude_session_id IN ('mu-activity', 'mu-dismissed')`)
    await t.db.execute(sql`DELETE FROM session_assignment WHERE claude_session_id = 'mu-dismissed'`)
    await t.db.execute(sql`DELETE FROM actual_spend WHERE tool = 'claude-ai'`)
  }

  it('the no-project remainder is split by state — only one of them is a worklist', async () => {
    await seedNoProjectStates()
    try {
      const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
      const w = p.where_it_went as Payload
      expect(w.untagged_usd).toBe('35.00')
      expect(w.no_project).toEqual({
        worklist_usd: '3.00',
        activity_tagged_usd: '7.00',
        dismissed_usd: '5.00',
        untaggable_usd: '20.00',
      })
      expect(Number(w.no_project.worklist_usd)).toBeLessThan(Number(w.untagged_usd))
    } finally {
      await clearNoProjectStates()
    }
  })

  it('the split still foots to the same remainder — reclassifying moves no dollar', async () => {
    await seedNoProjectStates()
    try {
      const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
      const w = p.where_it_went as Payload
      const np = w.no_project as Record<string, string>
      const sum = Object.values(np).reduce((a, v) => a + Number(v), 0)
      expect(sum).toBeCloseTo(Number(w.untagged_usd), 6)
      const mineSum = (w.rows as Payload[]).reduce((a, r) => a + Number(r.mine_usd), 0)
      expect(mineSum + Number(w.untagged_usd)).toBeCloseTo(Number(w.total_usd), 6)
    } finally {
      await clearNoProjectStates()
    }
  })

  it('a fill row dated ON the exclusive upper bound is outside the window', async () => {
    await seedNoProjectStates()
    await t.db.execute(sql`
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
      VALUES (${devId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
              '2026-08-01'::date, 'claude-code', 41, 4100, 'api-reconciled')`)
    try {
      const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
      const w = p.where_it_went as Payload
      expect(w.no_project.worklist_usd).toBe('3.00')
      const sum = Object.values(w.no_project as Record<string, string>).reduce(
        (a, v) => a + Number(v),
        0,
      )
      expect(sum).toBeCloseTo(Number(w.untagged_usd), 6)
    } finally {
      await t.db.execute(sql`DELETE FROM unaccounted_usage WHERE teammate_id = ${devId}::uuid`)
      await clearNoProjectStates()
    }
  })

  it('the last day INSIDE the window is still counted — the bound moved, not the arm', async () => {
    await seedNoProjectStates()
    await t.db.execute(sql`
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
      VALUES (${devId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
              '2026-07-31'::date, 'claude-code', 41, 4100, 'api-reconciled')`)
    try {
      const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
      const w = p.where_it_went as Payload
      expect(w.no_project.worklist_usd).toBe('44.00')
    } finally {
      await t.db.execute(sql`DELETE FROM unaccounted_usage WHERE teammate_id = ${devId}::uuid`)
      await clearNoProjectStates()
    }
  })

  it('a custom range carries NO allocation operand — budgets are monthly', async () => {
    const p = (await usageHandler(ev('window=30&from=2026-07-10&to=2026-07-12'))) as Payload
    for (const r of (p.where_it_went as Payload).rows as Payload[]) {
      expect('allocation_usd' in r).toBe(false)
    }
  })
})

describe('/me/usage — the chip operands follow the RESOLVED window (r3-M6)', () => {
  it('a historical month carries that month’s settling clock, not the current month’s', async () => {
    const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
    const states = p.providerStates as { vendor: string; state: string; settlesAt?: string }[]
    expect(states.find((v) => v.vendor === 'anthropic')!.settlesAt).toBe('2026-08-31T00:00:00.000Z')
    expect(states.find((v) => v.vendor === 'github')!.settlesAt).toBe('2026-08-08T00:00:00.000Z')
    for (const v of states) expect(v.state).not.toBe('estimated')
  })

  it('a custom range takes the LEAST settled month it spans, still from the window', async () => {
    const p = (await usageHandler(ev('window=30&from=2026-07-10&to=2026-07-12'))) as Payload
    const states = p.providerStates as { vendor: string; state: string; settlesAt?: string }[]
    expect(states.find((v) => v.vendor === 'anthropic')!.settlesAt).toBe('2026-08-31T00:00:00.000Z')
    for (const v of states) expect(v.state).not.toBe('estimated')
  })
})

describe('/me/usage — the new card legs + the D23 retirement (T24 server half)', () => {
  it('carries the model mix, and one tool\'s residency and engagement when it is opened, window-scoped', async () => {
    const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
    const claude = (await toolHandler(ev('tool=claude&month=2026-07'))) as Payload
    for (const gone of ['context_residency', 'session_economics', 'engagement']) expect(gone in p, gone).toBe(false)

    expect((claude.context_residency as Payload).segments).toEqual([
      { band: '0-200k', costUsd: 6 },
      { band: '200k+', costUsd: 2 },
    ])
    expect(claude.sessions).toBe(3)
    const mm = p.model_mix as Payload
    expect((mm.rows as Payload[]).map((r) => [r.key, r.cost_usd])).toEqual([
      ['claude-opus-5', '13.00'],
      ['claude-sonnet-5', '5.00'],
    ])
    expect(mm.total_usd).toBe('18.00')
    expect(claude.claude).toMatchObject({ sessions: 3, active_days: 3, web_searches: 7 })
    expect(JSON.stringify(claude.claude)).not.toMatch(/loc/i)
    expect(p.copilot_reported).toBe(false)
    expect(((await toolHandler(ev('tool=github-copilot&month=2026-07'))) as Payload).copilot).toBeNull()
  })

  it('the cache and aux legs are GONE; the kept legs survive', async () => {
    const p = (await usageHandler(ev('window=30&month=2026-07'))) as Payload
    expect('cache' in p).toBe(false)
    expect('aux' in p).toBe(false)
    expect(Array.isArray(p.insights)).toBe(true)
    expect(p.mix.by_model).toBeDefined()
    expect(p.providerStates).toBeDefined()
    expect(p.headline).toBeDefined()
  })
})

describe('Codex provider-recorded remainder', () => {
  it('keeps native units, excludes other callers and days outside the window, and reuses the MCP summary', async () => {
    const row = { teammateId: devId, regionId, orgUnitId, tool: 'codex', source: 'api-reconciled' }
    await t.db.insert(schema.unaccountedUsage).values([
      { ...row, day: '2026-07-21', costUsd: '0', credits: '12.3456', projectId: p1Id, tokens: 200n },
      { ...row, day: '2026-07-22', costUsd: '5.25', tokens: 0n },
      { ...row, day: '2026-07-23', costUsd: '0', credits: '99.00' },
      { ...row, day: '2026-07-20', costUsd: '90.50' },
      { ...row, day: '2026-07-22', teammateId: otherId, costUsd: '1234.50', credits: '90.00' },
    ])

    const combined = (await usageHandler(ev('window=30&from=2026-07-21&to=2026-07-22'))) as Payload
    expect(combined.codex_provider).toEqual({
      source: 'api-reconciled',
      cost_usd: '5.250000',
      credits: '12.3456',
      tokens: 200,
    })

    const creditsOnly = (await usageHandler(ev('window=30&from=2026-07-23&to=2026-07-23'))) as Payload
    expect(creditsOnly.codex_provider).toEqual({
      source: 'api-reconciled',
      cost_usd: null,
      credits: '99.0000',
      tokens: null,
    })

    const empty = (await usageHandler(ev('window=30&from=2026-07-01&to=2026-07-01'))) as Payload
    expect(empty.codex_provider).toBeUndefined()
    const mcpSummary = await getMyUsage(t.db, devId, new Date('2026-07-22T23:00:00.000Z'))
    expect(mcpSummary.codex_provider).toEqual({
      source: 'api-reconciled',
      cost_usd: '95.750000',
      credits: '12.3456',
      tokens: 200,
    })
  })
})

describe('/me/usage/tool — counts each tool’s own sessions', () => {
  it('an opened tool counts its own sessions only, by day and in all', async () => {
    const tool = async (name: string, rows: Array<{ conv: string | null; ts: string }>) => {
      const instanceId = randomUUID()
      await t.db.insert(schema.instanceAttestation).values({
        instanceId,
        principalOid: `oid-eng-${name}`,
        teammateId: devId,
        projectCodeHash: `h-eng-${name}`,
        rawProjectCode: 'MUW',
        tool: name,
        tsStart: new Date('2026-03-01T00:00:00.000Z'),
        regionId,
        orgUnitId,
      })
      for (const r of rows) {
        await t.db.insert(schema.attributionRecord).values({
          instanceId,
          claudeSessionId: r.conv,
          teammateId: devId,
          projectId: null,
          regionId,
          orgUnitId,
          tool: name,
          model: 'm',
          tokenType: 'output',
          tokens: 10n,
          costUsd: '1.00',
          fidelityTier: 'tier-1',
          costBasis: 'estimated',
          tsEvent: new Date(r.ts),
          sourceRunId: randomUUID(),
        })
      }
    }
    const opened = async (name: string) => (await toolHandler(ev(`tool=${name}&month=2026-03`))) as Payload
    expect(await opened('codex')).toMatchObject({ usd: '0.00', sessions: null, median_usd: null, models: [], days: [] })

    await tool('claude-code', [
      { conv: randomUUID(), ts: '2026-03-03T10:00:00.000Z' },
      { conv: randomUUID(), ts: '2026-03-04T10:00:00.000Z' },
    ])
    await tool('copilot-cli', [
      { conv: randomUUID(), ts: '2026-03-05T10:00:00.000Z' },
      { conv: randomUUID(), ts: '2026-03-06T10:00:00.000Z' },
      { conv: randomUUID(), ts: '2026-03-07T10:00:00.000Z' },
    ])
    await tool('codex', [
      { conv: randomUUID(), ts: '2026-03-08T10:00:00.000Z' },
      { conv: randomUUID(), ts: '2026-03-08T11:00:00.000Z' },
      { conv: randomUUID(), ts: '2026-03-09T10:00:00.000Z' },
    ])

    const claude = await opened('claude')
    expect([claude.sessions, claude.claude.sessions, claude.active_days]).toEqual([2, 2, 2])
    expect((await opened('github-copilot')).sessions).toBe(3)
    const codex = await opened('codex')
    expect([codex.sessions, codex.active_days, codex.median_usd]).toEqual([3, 2, 1])
    expect(codex.days.map((x: Payload) => [x.day, x.sessions, x.projects])).toEqual([['2026-03-09', 1, []], ['2026-03-08', 2, []]])
  })
})
