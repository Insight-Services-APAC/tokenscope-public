// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import {
  assertDaysNotArchived,
  assertEndDateChangeNotArchived,
  assertSelectionNotArchived,
  sessionDays,
} from '../../../server/usage/archive-guard'
import { coveredMonths, proveMonth, RETIREMENT_LOCK_ORDER } from '../../../server/workers/archive-provider-lane'
import { readFileSync } from 'node:fs'
import { dropM365Rollup } from '../../../server/m365/people'
import { comparePersonDays, dayTotals, pickSample, rankBySpend } from '../../../server/usage/provider-lane-probes'

const dialect = new PgDialect()

interface Seen {
  text: string
  params: unknown[]
}

function fakeTx(answer: (text: string) => Record<string, unknown>[]) {
  const seen: Seen[] = []
  const tx = {
    execute: async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q)
      seen.push({ text, params })
      return answer(text)
    },
    transaction: async (cb: (t: unknown) => Promise<unknown>) => cb(tx),
  }
  return { tx: tx as never, seen }
}

const FLOOR = '2025-07-01'
const withFloor = (floor: string | null) =>
  fakeTx((t) => {
    if (t.includes('FROM provider_usage_archive_state')) return [{ floor }]
    if (t.includes('FROM unaccounted_usage')) return [{ day: '2025-06-10' }]
    if (t.includes('FROM m365_session')) return [{ day: '2025-06-11' }]
    if (t.includes('FROM attribution_record')) return [{ day: '2025-06-12' }]
    if (t.includes('FROM project WHERE id')) return [{ old: '2025-08-01', next: null }]
    return []
  })

describe('the archived-day guard', () => {
  it('takes the floor row FOR SHARE in the writer own transaction', async () => {
    const { tx, seen } = withFloor(FLOOR)
    await assertDaysNotArchived(tx, ['2025-07-01'])
    expect(seen[0]!.text).toMatch(/FROM provider_usage_archive_state WHERE id = 'singleton' FOR SHARE/)
  })

  it('refuses a single-day writer (tag, clear, activity) below the floor with the 409', async () => {
    const { tx } = withFloor(FLOOR)
    await expect(assertDaysNotArchived(tx, ['2025-06-30'])).rejects.toMatchObject({ statusCode: 409, statusMessage: 'This day is archived' })
  })

  it('lets a day on or above the floor through, and everything when no floor is set', async () => {
    await expect(assertDaysNotArchived(withFloor(FLOOR).tx, ['2025-07-01', '2025-08-02'])).resolves.toBeUndefined()
    await expect(assertDaysNotArchived(withFloor(null).tx, ['2024-01-01'])).resolves.toBeUndefined()
  })

  it('refuses a session writer when any day of the session is below the floor', async () => {
    const { tx } = withFloor(FLOOR)
    const days = await sessionDays(tx, 't', ['s'])
    await expect(assertDaysNotArchived(tx, [...days, '2025-09-01'])).rejects.toMatchObject({ statusCode: 409 })
  })

  it('refuses a bulk dismiss or restore for each item class: unaccounted days, m365 sessions, Claude sessions', async () => {
    for (const sel of [
      { sessions: [], unaccounted: ['9a1e0000-0000-4000-8000-000000000001'], m365: [] },
      { sessions: [], unaccounted: [], m365: ['9a1e0000-0000-4000-8000-000000000002'] },
      { sessions: ['sess'], unaccounted: [], m365: [] },
    ]) {
      const { tx } = withFloor(FLOOR)
      await expect(assertSelectionNotArchived(tx, 'a', sel)).rejects.toMatchObject({ statusCode: 409 })
    }
  })

  it('refuses an end-date change that reaches below the floor, whichever side is earlier', async () => {
    const lastDays = (old: string | null, next: string | null, floor = FLOOR) =>
      fakeTx((t) => (t.includes('FROM provider_usage_archive_state') ? [{ floor }] : [{ old, next }])).tx
    await expect(assertEndDateChangeNotArchived(lastDays('2025-06-15', '2025-08-31'), 'p', '2025-09-01T00:00:00Z')).rejects.toMatchObject({ statusCode: 409 })
    await expect(assertEndDateChangeNotArchived(lastDays('2025-09-15', '2025-05-31'), 'p', '2025-06-01T00:00:00Z')).rejects.toMatchObject({ statusCode: 409 })
    await expect(assertEndDateChangeNotArchived(lastDays('2025-06-30', '2025-07-31'), 'p', '2025-08-01T00:00:00Z')).resolves.toBeUndefined()
    await expect(assertEndDateChangeNotArchived(lastDays('2025-06-15', '2025-06-15'), 'p', '2025-06-15T12:00:00Z')).resolves.toBeUndefined()
    await expect(assertEndDateChangeNotArchived(lastDays('2025-09-15', null), 'p', null)).resolves.toBeUndefined()
  })

  it('checks the day after the earlier last day: an end at 1 Mar 00:00 has 28 Feb as its last day, so 1 Mar is the first day that moves', async () => {
    const { tx, seen } = fakeTx((t) => (t.includes('FROM provider_usage_archive_state') ? [{ floor: '2026-03-02' }] : [{ old: '2026-02-28', next: '2026-03-31' }]))
    await expect(assertEndDateChangeNotArchived(tx, 'p', '2026-04-01T00:00:00Z')).rejects.toMatchObject({ statusCode: 409, data: { detail: expect.stringContaining('(2026-03-01)') } })
    expect(seen.find((s) => /project_last_day/.test(s.text))!.text).toMatch(/project_last_day\(end_date\).*project_last_day\(\$\d+::timestamptz\)/s)
    const atFloor = fakeTx((t) => (t.includes('FROM provider_usage_archive_state') ? [{ floor: '2026-03-01' }] : [{ old: '2026-02-28', next: '2026-03-31' }]))
    await expect(assertEndDateChangeNotArchived(atFloor.tx, 'p', '2026-04-01T00:00:00Z')).resolves.toBeUndefined()
  })
})

describe('the retirement commit path', () => {
  const run = async () => {
    const { tx, seen } = fakeTx((t) => {
      if (t.includes('count(*)::text AS rows')) return [{ rows: '0', cost: '0' }]
      if (t.includes('AS first')) return [{ floor: FLOOR, first: '2025-01-01' }]
      if (t.includes('AS floor FROM provider_usage_archive_state')) return [{ floor: FLOOR }]
      return []
    })
    const out = await proveMonth(tx, '2025-08-01', { commit: true, readers: [] })
    return { out, seen }
  }

  it('locks the floor row FOR UPDATE before any table lock, the delete and the floor move, so a writer that holds it for share is waited for', async () => {
    const { seen } = await run()
    const at = (re: RegExp) => seen.findIndex((s) => re.test(s.text))
    const lock = at(/provider_usage_archive_state WHERE id = 'singleton' FOR UPDATE/)
    expect(lock).toBeGreaterThan(-1)
    expect(lock).toBeLessThan(at(/LOCK TABLE /))
    expect(lock).toBeLessThan(at(/DELETE FROM provider_usage_fact/))
    expect(lock).toBeLessThan(at(/UPDATE provider_usage_archive_state/))
  })

  it('deletes only the proven range: from the old floor up to the end of the month', async () => {
    const { seen } = await run()
    const del = seen.find((s) => /DELETE FROM provider_usage_fact/.test(s.text))!
    expect(del.text).toMatch(/date >= .* AND date < /)
    expect(del.params).toEqual([FLOOR, '2025-09-01'])
  })

  it('compares person and day money again after the delete, and refuses a month whose live view lost a person', async () => {
    let compared = 0
    const { tx, seen } = fakeTx((t) => {
      if (t.includes('count(*)::text AS rows')) return [{ rows: '0', cost: '0' }]
      if (t.includes('AS first')) return [{ floor: FLOOR, first: '2025-01-01' }]
      if (t.includes('AS floor FROM provider_usage_archive_state')) return [{ floor: FLOOR }]
      if (t.includes('WITH live AS')) {
        compared += 1
        return compared === 1 ? [] : [{ teammate_id: 'lane-only', day: '2025-08-03', live_usd: '0', floor_usd: '4.5', cells: '1' }]
      }
      return []
    })
    const out = await proveMonth(tx, '2025-08-01', { commit: true, readers: [] })
    expect(compared).toBe(2)
    expect(out.ok).toBe(false)
    expect(!out.ok && out.reason).toMatch(/lane-only, 2025-08-03, by \$4\.5/)
    const del = seen.findIndex((s) => /DELETE FROM provider_usage_fact/.test(s.text))
    const second = seen.map((s, i) => (/WITH live AS/.test(s.text) ? i : -1)).filter((i) => i >= 0)[1]!
    expect(second).toBeGreaterThan(del)
    expect(seen.some((s) => /retire_provider_lane_partition/.test(s.text))).toBe(false)
  })

  it('holds the sources the resolved view reads that a writer can change', () => {
    expect(RETIREMENT_LOCK_ORDER).toEqual(expect.arrayContaining(['m365_session', 'm365_detail_fetch', 'session_quarantine']))
  })

  it('reads the first history from cheap indexed sources, not the resolved view', async () => {
    const { tx, seen } = fakeTx(() => [{ floor: null, first: '2025-03-12' }])
    expect(await coveredMonths(tx, '2025-05-01')).toEqual(['2025-03-01', '2025-04-01', '2025-05-01'])
    const text = seen[0]!.text
    expect(text).not.toMatch(/v_resolved_usage/)
    // why(invariant): an enrolment date is not usage, so it must not stretch the first proof back to before any spend
    expect(text).not.toMatch(/instance_attestation/)
    expect(text).toMatch(/attribution_record/)
    expect(text).toMatch(/actual_spend/)
    expect(text).toMatch(/reconciliation_record/)
    expect(text).toMatch(/m365_person_day/)
    expect(text).toMatch(/m365_session/)
    expect(text).toMatch(/copilot_pool_bill/)
  })
})

describe('the model series proof', () => {
  it('compares unrounded day money: two rows a cent apart in a half-cent split differ', () => {
    const a = dayTotals([{ day: '2025-06-01', cost_usd: '0.004' }, { day: '2025-06-01', cost_usd: '0.004' }])
    const b = dayTotals([{ day: '2025-06-01', cost_usd: '0.008' }])
    expect(a).toEqual(b)
    const c = dayTotals([{ day: '2025-06-01', cost_usd: '0.0049' }])
    expect(c).not.toEqual(dayTotals([{ day: '2025-06-01', cost_usd: '0.0041' }]))
  })
})

describe('the assignment routes', () => {
  it.each(['assignments.post.ts', 'assignments/[teammateId].delete.ts'])('%s checks the changed range against the floor', (file) => {
    const text = readFileSync(`${__dirname}/../../../server/api/v1/admin/projects/[id]/${file}`, 'utf8')
    expect(text).toMatch(/assertDaysNotArchived\(tx, \[/)
  })
})

describe('the named sample', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `t${String(i).padStart(2, '0')}`)
  const spend = new Map(ids.map((id, i) => [id, 100 - i]))
  const ranked = rankBySpend(ids, spend)

  it('is the same for the same month and size', () => {
    expect(pickSample(ranked, 10, '2025-06-01')).toEqual(pickSample(ranked, 10, '2025-06-01'))
  })

  it('opens with the largest spenders and rotates the rest month by month until every id is reached', () => {
    const a = pickSample(ranked, 10, '2025-06-01')
    expect(a.ids.slice(0, 5)).toEqual(ranked.slice(0, 5))
    expect(a.head).toBe(5)
    const b = pickSample(ranked, 10, '2025-07-01')
    expect(b.ids.slice(0, 5)).toEqual(a.ids.slice(0, 5))
    expect(b.ids.slice(5)).not.toEqual(a.ids.slice(5))
    const reached = new Set<string>()
    for (let m = 1; m <= 12; m++) for (const id of pickSample(ranked, 10, `2025-${String(m).padStart(2, '0')}-01`).ids) reached.add(id)
    expect(reached.size).toBe(ids.length)
  })

  it('takes everyone when the month has fewer ids than the sample', () => {
    expect(pickSample(ranked.slice(0, 4), 10, '2025-06-01').ids).toEqual(ranked.slice(0, 4))
  })
})

describe('the person and day comparison', () => {
  const answering = (live: Record<string, number>, floor: Record<string, number>) =>
    ({
      execute: async () => {
        const keys = new Set([...Object.keys(live), ...Object.keys(floor)])
        const diffs = [...keys]
          .map((k) => ({ k, l: live[k] ?? 0, f: floor[k] ?? 0 }))
          .filter((d) => Math.abs(d.l - d.f) >= 0.005)
          .sort((a, b) => Math.abs(b.l - b.f) - Math.abs(a.l - a.f))
        const [who, day] = (diffs[0]?.k ?? '|').split('|')
        return diffs.length
          ? [{ teammate_id: who, day, live_usd: String(diffs[0]!.l), floor_usd: String(diffs[0]!.f), cells: String(diffs.length) }]
          : []
      },
    }) as never

  it('passes on an untouched month', async () => {
    const same = { 'a|2025-06-01': 5, 'b|2025-06-01': 7 }
    expect(await comparePersonDays(answering(same, { ...same }), '2025-06-01', '2025-07-01')).toBeNull()
  })

  it('catches money moved between two people of one unit while every total is equal', async () => {
    const live = { 'a|2025-06-01': 5, 'b|2025-06-01': 7 }
    const floor = { 'a|2025-06-01': 7, 'b|2025-06-01': 5 }
    expect(Object.values(live).reduce((x, y) => x + y)).toBe(Object.values(floor).reduce((x, y) => x + y))
    const found = await comparePersonDays(answering(live, floor), '2025-06-01', '2025-07-01')
    expect(found).toMatchObject({ day: '2025-06-01', cells: 2 })
    expect(['a', 'b']).toContain(found!.teammateId)
  })

  it('asks the database once, grouped by person and day, over both stores', async () => {
    const { tx, seen } = fakeTx(() => [])
    await comparePersonDays(tx, '2025-01-01', '2025-07-01')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.text).toMatch(/FROM v_resolved_usage/)
    expect(seen[0]!.text).toMatch(/FROM usage_rollup_daily/)
    expect(seen[0]!.text).toMatch(/GROUP BY 1, 2/)
    expect(seen[0]!.text).toMatch(/round\(live_usd, 2\) IS DISTINCT FROM round\(floor_usd, 2\)/)
  })
})

describe('switching Microsoft 365 off', () => {
  it('deletes the rollup rows only from the archive floor up, in both tables', async () => {
    const { tx, seen } = fakeTx(() => [])
    await dropM365Rollup(tx)
    expect(seen).toHaveLength(2)
    for (const [i, table] of ['usage_rollup_daily', 'usage_unit_daily'].entries()) {
      expect(seen[i]!.text).toMatch(new RegExp(`DELETE FROM ${table} WHERE tool = \\$1 AND day >= COALESCE\\(`))
      expect(seen[i]!.text).toMatch(/provider_usage_archive_state/)
    }
  })
})

describe('the stale dismissal sweep', () => {
  it('finds a session by the same key the worklist uses, including a record with no Claude session id', () => {
    const text = readFileSync(`${__dirname}/../../../server/utils/stale-dismissals.ts`, 'utf8')
    expect(text).toMatch(/ar\.claude_session_id IS NULL AND ar\.instance_id::text = sa\.claude_session_id/)
  })
})
