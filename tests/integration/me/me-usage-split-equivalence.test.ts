// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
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
import {
  completeProjectSpend,
  completeTeammateModelMix,
} from '../../../server/usage/complete-spend'
import { getMyUsage } from '../../../server/utils/me-queries'
import { getMyToolGaps, getMyDeclaredPersonal } from '../../../server/utils/me-lens'

let t: TestDb
let ids: KnownOutcomeIds

const NOW_ISO = KO_NOW.toISOString()
const TODAY = NOW_ISO.slice(0, 10)
const GATE: RollupGate = { settledThrough: '2026-05-14', todayUtc: TODAY }

const WINDOW = { startIso: '2026-05-01T00:00:00.000Z', endIso: NOW_ISO }

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)

  const inst = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record
     WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
  const instId = inst[0]!.id
  const boundaryRow = async (day: string, cost: number, projectId: string | null = null) => {
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event,
         claude_session_id)
      VALUES (${instId}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid, ${ids.uApacCto}::uuid,
              ${ids.uApacCto}::uuid, ${projectId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input',
              1000, ${cost}, 'tier-1', 'estimated', ${day}::timestamptz,
              ${'conv-boundary-' + day + (projectId ?? '')})`
  }
  await boundaryRow('2026-05-15T09:00:00Z', 7)
  await boundaryRow('2026-05-14T09:00:00Z', 11)
  await boundaryRow('2026-04-25T09:00:00Z', 13)

  await boundaryRow('2026-05-15T10:00:00Z', 5, ids.projScholarship)
  await boundaryRow('2026-05-14T10:00:00Z', 9, ids.projScholarship)
  await boundaryRow('2026-04-25T10:00:00Z', 17, ids.projScholarship)

  await t.client`
    UPDATE attribution_record SET identity_state = 'provisional'
     WHERE teammate_id = ${ids.alice}::uuid
       AND ts_event >= '2026-05-14T00:00:00Z'::timestamptz
       AND ts_event <  '2026-05-15T00:00:00Z'::timestamptz`

  await buildUsageRollup(t.db)
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('teammateWindowDaily — split vs view', () => {
  it('returns exactly the same days and the same money', async () => {
    const viaView = await teammateWindowDaily(t.db, ids.alice, WINDOW, null)
    const viaSplit = await teammateWindowDaily(t.db, ids.alice, WINDOW, GATE)
    expect(viaSplit).toEqual(viaView)
  })

  it('the estate actually has money in it, so equality is not two empty sets', async () => {
    const viaView = await teammateWindowDaily(t.db, ids.alice, WINDOW, null)
    const total = viaView.days.reduce((a, d) => a + d.costUsd, 0)
    expect(viaView.days.length).toBeGreaterThan(0)
    expect(total).toBeGreaterThan(0)
  })

  it('spans the boundary: days on BOTH sides of settledThrough are present', async () => {
    const viaSplit = await teammateWindowDaily(t.db, ids.alice, WINDOW, GATE)
    const settled = viaSplit.days.filter((d) => d.day <= GATE.settledThrough)
    const live = viaSplit.days.filter((d) => d.day >= GATE.todayUtc)
    expect(settled.length, 'no settled days — the rollup arm is untested').toBeGreaterThan(0)
    expect(live.length, 'no rows on today — the LIVE arm is untested').toBeGreaterThan(0)
    expect(settled.reduce((a, d) => a + d.costUsd, 0)).toBeGreaterThan(0)
    expect(live.reduce((a, d) => a + d.costUsd, 0)).toBeGreaterThan(0)
  })

  it('an OVERLAPPING settledThrough is harmless — the window end clips it', async () => {
    const overlapping: RollupGate = { settledThrough: TODAY, todayUtc: TODAY }
    const good = await teammateWindowDaily(t.db, ids.alice, WINDOW, GATE)
    const bad = await teammateWindowDaily(t.db, ids.alice, WINDOW, overlapping)
    const sum = (r: typeof good) => r.days.reduce((a, d) => a + d.costUsd, 0)
    expect(sum(bad)).toBe(sum(good))
    expect(sum(good)).toBeGreaterThan(0)
  })
})

describe('teammateWindowProjects — split vs view', () => {
  it('returns the same projects, the same money, in the same order', async () => {
    const viaView = await teammateWindowProjects(t.db, ids.alice, WINDOW, null)
    const viaSplit = await teammateWindowProjects(t.db, ids.alice, WINDOW, GATE)
    expect(viaSplit).toEqual(viaView)
  })

  it('has projects with money on BOTH sides of the boundary', async () => {
    const [sides] = await t.client<{ settled: string; live: string }[]>`
      SELECT COALESCE(SUM(cost_usd) FILTER (
               WHERE (ts_event AT TIME ZONE 'UTC')::date <= ${GATE.settledThrough}::date), 0)::text AS settled,
             COALESCE(SUM(cost_usd) FILTER (
               WHERE (ts_event AT TIME ZONE 'UTC')::date >= ${GATE.todayUtc}::date), 0)::text AS live
        FROM v_complete_usage
       WHERE teammate_id = ${ids.alice}::uuid
         AND project_id IS NOT NULL
         AND ts_event >= ${WINDOW.startIso}::timestamptz
         AND ts_event < ${WINDOW.endIso}::timestamptz`
    expect(Number(sides!.settled), 'no project spend on the ROLLUP side').toBeGreaterThan(0)
    expect(Number(sides!.live), 'no project spend on the LIVE side').toBeGreaterThan(0)
  })
})

describe('teammateClaudeWindow — split vs view', () => {
  const DAY_BOUNDS = { from: '2026-05-01', to: '2026-05-15' }

  it('returns the same surfaces, money and ACTIVE DAY COUNT', async () => {
    const viaView = await teammateClaudeWindow(t.db, ids.alice, WINDOW, DAY_BOUNDS, null)
    const viaSplit = await teammateClaudeWindow(t.db, ids.alice, WINDOW, DAY_BOUNDS, GATE)
    expect(viaSplit).toEqual(viaView)
  })

  it('activeDays is a UNION of day sets, not a sum of two counts', async () => {
    const viaView = await teammateClaudeWindow(t.db, ids.alice, WINDOW, DAY_BOUNDS, null)
    const viaSplit = await teammateClaudeWindow(t.db, ids.alice, WINDOW, DAY_BOUNDS, GATE)
    expect(viaSplit.activeDays).toBe(viaView.activeDays)
    expect(viaView.activeDays).toBeGreaterThan(1)
  })

  it('has claude spend on BOTH sides of the boundary', async () => {
    const [sides] = await t.client<{ settled: string; live: string }[]>`
      SELECT COALESCE(SUM(cost_usd) FILTER (
               WHERE (ts_event AT TIME ZONE 'UTC')::date <= ${GATE.settledThrough}::date), 0)::text AS settled,
             COALESCE(SUM(cost_usd) FILTER (
               WHERE (ts_event AT TIME ZONE 'UTC')::date >= ${GATE.todayUtc}::date), 0)::text AS live
        FROM v_complete_usage
       WHERE teammate_id = ${ids.alice}::uuid
         AND tool = 'claude-code'
         AND ts_event >= ${WINDOW.startIso}::timestamptz
         AND ts_event < ${WINDOW.endIso}::timestamptz`
    expect(Number(sides!.settled), 'no claude spend on the ROLLUP side').toBeGreaterThan(0)
    expect(Number(sides!.live), 'no claude spend on the LIVE side').toBeGreaterThan(0)
  })
})

describe('frontierDay across the split', () => {
  it('is the MAXIMUM populated day, not the last day of either arm alone', async () => {
    const viaView = await teammateWindowDaily(t.db, ids.alice, WINDOW, null)
    const viaSplit = await teammateWindowDaily(t.db, ids.alice, WINDOW, GATE)
    expect(viaSplit.frontierDay).toBe(viaView.frontierDay)
    expect(viaSplit.frontierDay).toBe(TODAY)
  })
})

describe('a PAST-ENDED window — the shape the current-month cases cannot expose', () => {
  const APRIL = { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' }

  it('daily: a completed month must not absorb spend from after its end', async () => {
    const viaView = await teammateWindowDaily(t.db, ids.alice, APRIL, null)
    const viaSplit = await teammateWindowDaily(t.db, ids.alice, APRIL, GATE)
    expect(viaSplit).toEqual(viaView)
  })

  it('projects: same window, same guarantee', async () => {
    const viaView = await teammateWindowProjects(t.db, ids.alice, APRIL, null)
    const viaSplit = await teammateWindowProjects(t.db, ids.alice, APRIL, GATE)
    expect(viaSplit).toEqual(viaView)
  })

  it('claude: same window, same guarantee', async () => {
    const bounds = { from: '2026-04-01', to: '2026-04-30' }
    const viaView = await teammateClaudeWindow(t.db, ids.alice, APRIL, bounds, null)
    const viaSplit = await teammateClaudeWindow(t.db, ids.alice, APRIL, bounds, GATE)
    expect(viaSplit).toEqual(viaView)
  })

  it('the estate HAS spend after April, or these three prove nothing', async () => {
    const may = await teammateWindowDaily(t.db, ids.alice, WINDOW, null)
    expect(may.days.length, 'no May spend — the over-read cannot be detected').toBeGreaterThan(0)
    expect(may.days.reduce((a, d) => a + d.costUsd, 0)).toBeGreaterThan(0)
  })
})

describe('teammateWindowDailyForProjects — split vs view', () => {
  it('returns the same per-day map for a current window', async () => {
    const projects = await teammateWindowProjects(t.db, ids.alice, WINDOW, null)
    const projectIds = projects.map((p) => p.projectId)
    expect(projectIds.length, 'no projects — the comparison is two empty maps').toBeGreaterThan(0)

    const viaView = await teammateWindowDailyForProjects(t.db, ids.alice, WINDOW, projectIds, null)
    const viaSplit = await teammateWindowDailyForProjects(t.db, ids.alice, WINDOW, projectIds, GATE)
    expect([...viaSplit.entries()].sort()).toEqual([...viaView.entries()].sort())
    expect(viaView.size).toBeGreaterThan(0)
  })

  it('and for a PAST-ENDED window, where the upper bound is load-bearing', async () => {
    const APRIL = { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' }
    const projects = await teammateWindowProjects(t.db, ids.alice, WINDOW, null)
    const projectIds = projects.map((p) => p.projectId)
    const viaView = await teammateWindowDailyForProjects(t.db, ids.alice, APRIL, projectIds, null)
    const viaSplit = await teammateWindowDailyForProjects(t.db, ids.alice, APRIL, projectIds, GATE)
    expect([...viaSplit.entries()].sort()).toEqual([...viaView.entries()].sort())
  })
})

describe('a window entirely inside TODAY — the rollup arm covers nothing', () => {
  const TODAY_ONLY = { startIso: `${TODAY}T00:00:00.000Z`, endIso: NOW_ISO }

  it('daily agrees with the view', async () => {
    const viaView = await teammateWindowDaily(t.db, ids.alice, TODAY_ONLY, null)
    const viaSplit = await teammateWindowDaily(t.db, ids.alice, TODAY_ONLY, GATE)
    expect(viaSplit).toEqual(viaView)
    expect(viaView.days.length).toBeGreaterThan(0)
  })

  it('projects agrees with the view', async () => {
    const viaView = await teammateWindowProjects(t.db, ids.alice, TODAY_ONLY, null)
    const viaSplit = await teammateWindowProjects(t.db, ids.alice, TODAY_ONLY, GATE)
    expect(viaSplit).toEqual(viaView)
    expect(viaView.length).toBeGreaterThan(0)
  })
})

describe('complete-spend reads — split vs view', () => {
  it('completeTeammateModelMix agrees, current and past-ended windows', async () => {
    for (const w of [
      WINDOW,
      { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' },
    ]) {
      const viaView = await completeTeammateModelMix(t.db, ids.alice, w, null)
      const viaSplit = await completeTeammateModelMix(t.db, ids.alice, w, GATE)
      expect(viaSplit, `window ${w.startIso}`).toEqual(viaView)
    }
    const cur = await completeTeammateModelMix(t.db, ids.alice, WINDOW, null)
    expect(cur.totalUsd).toBeGreaterThan(0)
  })

  it('completeProjectSpend takes NO gate — the signature is the guarantee', async () => {
    const projects = await teammateWindowProjects(t.db, ids.alice, WINDOW, null)
    const projectIds = projects.map((p) => p.projectId)
    const cur = await completeProjectSpend(t.db, WINDOW, { projectIds })
    expect(cur.size, 'no project spend — the assertion below is vacuous').toBeGreaterThan(0)

    const narrow = await completeProjectSpend(
      t.db,
      { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-02T00:00:00.000Z' },
      { projectIds },
    )
    const wide = await completeProjectSpend(
      t.db,
      { startIso: '2020-01-01T00:00:00.000Z', endIso: KO_NOW.toISOString() },
      { projectIds },
    )
    const sum = (m: Map<string, { costUsd: number }>) =>
      [...m.values()].reduce((a, v) => a + v.costUsd, 0)
    expect(sum(narrow)).toBeLessThan(sum(wide))
  })
})

describe('getMyUsage — the MTD headline and quota', () => {
  it('agrees between split and view, including the project buckets', async () => {
    const viaView = await getMyUsage(t.db, ids.alice, KO_NOW, null)
    const viaSplit = await getMyUsage(t.db, ids.alice, KO_NOW, GATE)
    expect(viaSplit).toEqual(viaView)
  })

  it('carries real money and real buckets, so equality is not two empty shapes', async () => {
    const viaView = await getMyUsage(t.db, ids.alice, KO_NOW, null)
    expect(Number(viaView.total_cost_usd ?? 0)).toBeGreaterThan(0)
  })
})

describe('getMyToolGaps — the lens disclosure', () => {
  it('agrees between split and view', async () => {
    const viaView = await getMyToolGaps(t.db, ids.alice, KO_NOW, null)
    const viaSplit = await getMyToolGaps(t.db, ids.alice, KO_NOW, GATE)
    expect(viaSplit).toEqual(viaView)
    expect(viaView.length, 'no tool gaps — the comparison is two empty lists').toBeGreaterThan(0)
  })
})

describe('a REFUSED split still respects the window', () => {
  const REFUSED = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-10T12:00:00.000Z' }

  it('completeTeammateModelMix: a refused window equals the ungated window', async () => {
    const gated = await completeTeammateModelMix(t.db, ids.alice, REFUSED, GATE)
    const ungated = await completeTeammateModelMix(t.db, ids.alice, REFUSED, null)
    expect(gated).toEqual(ungated)
    const wider = await completeTeammateModelMix(
      t.db,
      ids.alice,
      { startIso: '2020-01-01T00:00:00.000Z', endIso: KO_NOW.toISOString() },
      null,
    )
    expect(gated.totalUsd).toBeGreaterThan(0)
    expect(gated.totalUsd).toBeLessThan(wider.totalUsd)
  })
})

describe('a boundary MOVED BACK by a stale day (issue 751)', () => {
  const MOVED: RollupGate = { settledThrough: '2026-05-08', todayUtc: TODAY }
  const DAY_BOUNDS = { from: '2026-05-01', to: '2026-05-15' }

  it('daily, projects, claude and the model mix agree with the view', async () => {
    expect(await teammateWindowDaily(t.db, ids.alice, WINDOW, MOVED)).toEqual(
      await teammateWindowDaily(t.db, ids.alice, WINDOW, null),
    )
    expect(await teammateWindowProjects(t.db, ids.alice, WINDOW, MOVED)).toEqual(
      await teammateWindowProjects(t.db, ids.alice, WINDOW, null),
    )
    expect(await teammateClaudeWindow(t.db, ids.alice, WINDOW, DAY_BOUNDS, MOVED)).toEqual(
      await teammateClaudeWindow(t.db, ids.alice, WINDOW, DAY_BOUNDS, null),
    )
    expect(await completeTeammateModelMix(t.db, ids.alice, WINDOW, MOVED)).toEqual(
      await completeTeammateModelMix(t.db, ids.alice, WINDOW, null),
    )
  })

  it('the per-project day map and the MTD headline agree with the view', async () => {
    const projectIds = (await teammateWindowProjects(t.db, ids.alice, WINDOW, null)).map((p) => p.projectId)
    const viaView = await teammateWindowDailyForProjects(t.db, ids.alice, WINDOW, projectIds, null)
    const viaSplit = await teammateWindowDailyForProjects(t.db, ids.alice, WINDOW, projectIds, MOVED)
    expect([...viaSplit.entries()].sort()).toEqual([...viaView.entries()].sort())
    expect(await getMyUsage(t.db, ids.alice, KO_NOW, MOVED)).toEqual(await getMyUsage(t.db, ids.alice, KO_NOW, null))
    expect(await getMyToolGaps(t.db, ids.alice, KO_NOW, MOVED)).toEqual(await getMyToolGaps(t.db, ids.alice, KO_NOW, null))
  })

  it('declared-personal agrees with the view for a declaration before, on and after the moved boundary', async () => {
    await t.client`INSERT INTO personal_subscription_declaration
        (teammate_id, tool, subscription_type, monthly_cost_usd, declared_at)
      VALUES (${ids.alice}::uuid, 'claude-code', 'Claude Max 20', 200, '2026-05-03T12:00:00Z')`
    try {
      for (const at of ['2026-05-03T12:00:00Z', '2026-05-09T12:00:00Z', '2026-05-12T12:00:00Z']) {
        await t.client`UPDATE personal_subscription_declaration SET declared_at = ${at}::timestamptz
                        WHERE teammate_id = ${ids.alice}::uuid AND tool = 'claude-code'`
        const viaView = await getMyDeclaredPersonal(t.db, ids.alice, KO_NOW, null)
        if (at === '2026-05-03T12:00:00Z') {
          expect(viaView.length).toBe(1)
          expect(Number(viaView[0]!.usage_mtd_usd), 'no spend behind it').toBeGreaterThan(0)
        }
        expect(await getMyDeclaredPersonal(t.db, ids.alice, KO_NOW, MOVED), `declared at ${at}`).toEqual(viaView)
      }
    } finally {
      await t.client`DELETE FROM personal_subscription_declaration
                      WHERE teammate_id = ${ids.alice}::uuid AND tool = 'claude-code'`
    }
  })

  it('the fixture has spend between the moved boundary and today, or the cases prove nothing', async () => {
    const days = (await teammateWindowDaily(t.db, ids.alice, WINDOW, null)).days
    expect(days.some((d) => d.day > MOVED.settledThrough && d.day < TODAY && d.costUsd > 0)).toBe(true)
  })
})
