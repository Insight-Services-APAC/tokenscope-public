// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, KO_NOW, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { buildUsageRollup } from '../helpers/usage-rollup'
import {
  teammateWindowDaily,
  teammateWindowProjects,
  teammateClaudeWindow,
  teammateWindowDailyForProjects,
} from '../../../server/usage/me-usage-window'
import type { RollupGate } from '../../../server/usage/rollup-gate'
import { liveRows, withLiveCopy } from '../../../server/usage/me-live-copy'
import { liveOf } from '../../../server/usage/m365-lane'
import { completeProjectSpend, completeTeammateModelMix, projectTotalsBasis } from '../../../server/usage/complete-spend'
import { myToolProjectSpend } from '../../../server/usage/me-tool-spend'
import { getMyUsage } from '../../../server/utils/me-queries'
import { getMyToolGaps } from '../../../server/utils/me-lens'

let t: TestDb
let ids: KnownOutcomeIds

const NOW_ISO = KO_NOW.toISOString()
const TODAY = NOW_ISO.slice(0, 10)
const MONTH_START = `${TODAY.slice(0, 7)}-01T00:00:00.000Z`
const DAY_BOUNDS = { from: `${TODAY.slice(0, 7)}-01`, to: TODAY }
const MTD = { startIso: MONTH_START, endIso: NOW_ISO }
const WINDOW = { startIso: MONTH_START, endIso: NOW_ISO }
const shift = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00.000Z`) + by * 86_400_000).toISOString().slice(0, 10)
const GATES: Record<string, RollupGate> = {
  'today live': { settledThrough: shift(TODAY, -1), todayUtc: TODAY },
  'a stale tail': { settledThrough: shift(TODAY, -5), todayUtc: TODAY },
}

type Db = TestDb['db']

async function readAll(db: Db, mtdGate: RollupGate, pageGate: RollupGate, page: { startIso: string; endIso: string }) {
  const projectIds = (await teammateWindowProjects(db, ids.alice, page, null)).map((p) => p.projectId)
  const bounds = { from: page.startIso.slice(0, 10), to: TODAY }
  return {
    daily: await teammateWindowDaily(db, ids.alice, page, pageGate),
    projects: await teammateWindowProjects(db, ids.alice, page, pageGate),
    claude: await teammateClaudeWindow(db, ids.alice, page, bounds, pageGate),
    dailyForProjects: await teammateWindowDailyForProjects(db, ids.alice, page, projectIds, pageGate),
    models: await completeTeammateModelMix(db, ids.alice, page, pageGate),
    toolSpend: await myToolProjectSpend(db, ids.alice, MTD, mtdGate, { withM365: false }),
    usage: await getMyUsage(db, ids.alice, KO_NOW, mtdGate),
    toolGaps: await getMyToolGaps(db, ids.alice, KO_NOW, mtdGate),
    projectTotals: [...(await completeProjectSpend(db, page, {
      projectIds: [ids.projScholarship, ids.projDeliveryx],
      rollup: await projectTotalsBasis(db, NOW_ISO, page),
      ownLive: { teammateId: ids.alice, gate: pageGate },
    })).entries()].sort(([a], [b]) => a.localeCompare(b)),
  }
}

const PAGES = {
  'the month': WINDOW,
  'a custom range inside it': { startIso: `${shift(TODAY, -6)}T00:00:00.000Z`, endIso: NOW_ISO },
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  const [inst] = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
  for (const [i, back] of [0, 0, 1, 3].entries()) {
    const at = `${shift(TODAY, -back)}T0${i}:30:00Z`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid, ${ids.uApacCto}::uuid,
              ${ids.uApacCto}::uuid, ${i % 2 === 0 ? ids.projScholarship : null}::uuid, 'claude-code', 'claude-sonnet-4-6',
              'input', 1000, ${3 + i}, 'tier-1', 'estimated', ${at}::timestamptz, ${`conv-live-copy-${i}`})`
  }
  const [bobInst] = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.bob}::uuid LIMIT 1`
  await t.client`
    INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
       tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst!.id}::uuid, ${ids.bob}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid,
            ${ids.uApacDelivery}::uuid, ${ids.projDeliveryx}::uuid, 'claude-code', 'claude-sonnet-4-6',
            'input', 1000, 7, 'tier-1', 'estimated', ${`${TODAY}T05:30:00Z`}::timestamptz, 'conv-live-copy-other')`
  await buildUsageRollup(t.db)
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('My usage live copy (issue 814)', () => {
  for (const [name, gate] of Object.entries(GATES)) {
    for (const [pageName, page] of Object.entries(PAGES)) {
      it(`every gated reader answers the same from the copy as from the view: ${name}, ${pageName}`, async () => {
        await t.db.transaction(async (txIn) => {
          const tx = txIn as unknown as Db
          await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`)
          const viaView = await readAll(tx, gate, gate, page)
          const [mtdGate, pageGate] = await withLiveCopy(tx, ids.alice, [gate, gate], [MTD, page])
          expect(mtdGate?.live).toBeDefined()
          expect(pageGate?.live).toBeDefined()
          expect(new PgDialect().sqlToQuery(liveRows(pageGate!, ids.alice, `${shift(gate.settledThrough, 1)}T00:00:00.000Z`, NOW_ISO)).sql)
            .toMatch(/^pg_temp\.ts_me_live_[0-9a-f]{16}$/)
          const viaCopy = await readAll(tx, mtdGate!, pageGate!, page)
          expect(viaCopy).toEqual(viaView)
          expect(viaView.projectTotals.map(([id]) => id)).toEqual([ids.projScholarship, ids.projDeliveryx].sort())
          expect(viaView.daily.totalUsd).toBeGreaterThan(0)
          expect(viaView.claude.activeDays).toBeGreaterThan(0)
        })
      })
    }
  }

  it('the Claude surfaces and their distinct days match a direct count over the view (one statement now, two before)', async () => {
    const claude = await teammateClaudeWindow(t.db, ids.alice, WINDOW, DAY_BOUNDS, GATES['today live']!)
    const direct = [...(await t.db.execute<{ tool: string; usd: string; days: string }>(sql`
      SELECT tool, SUM(cost_usd)::text AS usd, COUNT(DISTINCT (ts_event AT TIME ZONE 'UTC')::date)::text AS days
        FROM v_resolved_usage
       WHERE teammate_id = ${ids.alice}::uuid AND tool LIKE 'claude%'
         AND ts_event >= ${WINDOW.startIso}::timestamptz AND ts_event < ${WINDOW.endIso}::timestamptz
       GROUP BY ROLLUP (tool)`))]
    const all = direct.find((r) => r.tool === null)
    expect(claude.activeDays).toBe(Number(all?.days ?? 0))
    expect(claude.activeDays).toBeGreaterThan(0)
    const byTool = Object.fromEntries(direct.filter((r) => r.tool !== null).map((r) => [r.tool, Number(r.usd)]))
    expect(Object.fromEntries(claude.surfaces.map((x) => [x.tool, x.usd]))).toEqual(byTool)
  })

  it('the copy holds exactly the view rows of that person over its range', async () => {
    await t.db.transaction(async (txIn) => {
      const tx = txIn as unknown as Db
      const gate = GATES['a stale tail']!
      const [g] = await withLiveCopy(tx, ids.alice, [gate], [WINDOW])
      const c = g!.live!
      const copy = [...(await tx.execute<{ n: string; usd: string }>(sql.raw(
        `SELECT COUNT(*)::text AS n, COALESCE(SUM(cost_usd), 0)::text AS usd FROM pg_temp.${c.relation}`)))][0]
      const view = [...(await tx.execute<{ n: string; usd: string }>(sql`
        SELECT COUNT(*)::text AS n, COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_resolved_usage
         WHERE teammate_id = ${ids.alice}::uuid AND ts_event >= ${c.from}::timestamptz AND ts_event < ${c.to}::timestamptz`))][0]
      expect(copy).toEqual(view)
      expect(Number(copy!.n)).toBeGreaterThan(0)
    })
  })

  it('reads the view for another person, or for an arm the copy does not cover', async () => {
    await t.db.transaction(async (txIn) => {
      const tx = txIn as unknown as Db
      const gate = GATES['today live']!
      const [g] = await withLiveCopy(tx, ids.alice, [gate], [WINDOW])
      const text = (x: ReturnType<typeof liveRows>) => new PgDialect().sqlToQuery(x).sql
      const view = text(liveOf('v_resolved_usage'))
      const liveFrom = `${TODAY}T00:00:00.000Z`
      expect(text(liveRows(g!, ids.alice, liveFrom, NOW_ISO))).toMatch(/^pg_temp\./)
      expect(text(liveRows(g!, ids.bob, liveFrom, NOW_ISO))).toBe(view)
      expect(text(liveRows(g!, ids.alice, `${shift(TODAY, -1)}T00:00:00.000Z`, NOW_ISO))).toBe(view)
      expect(text(liveRows(g!, ids.alice, liveFrom, new Date(KO_NOW.getTime() + 60_000).toISOString()))).toBe(view)
      expect(text(liveRows(gate, ids.alice, liveFrom, NOW_ISO))).toBe(view)
    })
  })

  it('a transaction that cannot hold the copy falls back to the view and stays usable', async () => {
    await t.db.transaction(async (txIn) => {
      const tx = txIn as unknown as Db
      await tx.execute(sql`SET TRANSACTION READ ONLY`)
      const gate = GATES['today live']!
      const gates = await withLiveCopy(tx, ids.alice, [gate, gate], [MTD, WINDOW])
      expect(gates[0]?.live).toBeUndefined()
      expect(gates[1]?.live).toBeUndefined()
      const after = await teammateWindowDaily(tx, ids.alice, WINDOW, gates[1]!)
      expect(after).toEqual(await teammateWindowDaily(tx, ids.alice, WINDOW, gate))
    })
  })

  it('makes no copy when no gate has a live arm', async () => {
    await t.db.transaction(async (txIn) => {
      const tx = txIn as unknown as Db
      const [g] = await withLiveCopy(tx, ids.alice, [null], [WINDOW])
      expect(g).toBeNull()
      const closed = { startIso: MONTH_START, endIso: `${shift(TODAY, -5)}T00:00:00.000Z` }
      const [h] = await withLiveCopy(tx, ids.alice, [GATES['today live']!], [closed])
      expect(h?.live).toBeUndefined()
    })
  })
})
