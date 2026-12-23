// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  FLEET_LOOKBACK_MS,
  WEDGED_RUNNING_MS,
  cronIntervalMs,
  decideConditionAction,
  isWorkerFailing,
  latestRunPartlyFailed,
  workerDeadlineMs,
  type ConditionObservation,
  type ConditionState,
} from '../../../server/workers/ops-alert'
import { decideAttributionStall } from '../../../server/usage/attribution-stall'
import { WORKERS } from '../../../server/workers/registry'
import { zeroWriteStreak, type ReaderRun } from '../../../server/workers/read-path-health'
import type { SourceCoverageStatus } from '../../../server/azure/dcr-metrics'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = Date.parse('2026-07-15T12:00:00Z')

describe('cronIntervalMs (ar-M13 input)', () => {
  it('parses every cadence shape the registry uses', () => {
    expect(cronIntervalMs('*/5 * * * *')).toBe(5 * MIN)
    expect(cronIntervalMs('*/15 * * * *')).toBe(15 * MIN)
    expect(cronIntervalMs('9,24,39,54 * * * *')).toBe(15 * MIN)
    expect(cronIntervalMs('7,52 * * * *')).toBe(45 * MIN)
    expect(cronIntervalMs('0 * * * *')).toBe(HOUR)
    expect(cronIntervalMs('0 */6 * * *')).toBe(6 * HOUR)
    expect(cronIntervalMs('30 4 * * *')).toBe(DAY)
    expect(cronIntervalMs('50 23 * * 0')).toBe(7 * DAY)
    expect(cronIntervalMs('0 4 1 * *')).toBe(31 * DAY)
  })

  it('returns null for shapes it cannot price (degrade loudly, never misclassify)', () => {
    expect(cronIntervalMs('')).toBeNull()
    expect(cronIntervalMs('* * *')).toBeNull()
    expect(cronIntervalMs('*/0 * * * *')).toBeNull()
    expect(cronIntervalMs('0 */0 * * *')).toBeNull()
    expect(cronIntervalMs('5 * * * *')).toBe(HOUR)
    expect(cronIntervalMs('61 * * * *')).toBeNull()
    expect(cronIntervalMs('99,120 * * * *')).toBeNull()
    expect(cronIntervalMs('*/x * * * *')).toBeNull()
  })

  it('parses EVERY live registry recommendedCron — a new cron shape must extend the parser', () => {
    for (const w of WORKERS) {
      expect(cronIntervalMs(w.recommendedCron), `unparseable cron for ${w.name}: '${w.recommendedCron}'`).not.toBeNull()
    }
  })
})

describe('workerDeadlineMs — 3× interval, min 1 h (ar-M13)', () => {
  it('clamps fast cadences to the 1 h floor and scales slow ones', () => {
    expect(workerDeadlineMs('*/5 * * * *')).toBe(HOUR)
    expect(workerDeadlineMs('*/30 * * * *')).toBe(90 * MIN)
    expect(workerDeadlineMs('0 */6 * * *')).toBe(18 * HOUR)
    expect(workerDeadlineMs('50 23 * * 0')).toBe(21 * DAY)
    expect(workerDeadlineMs('nonsense')).toBeNull()
  })
})

function fleetRuns(specs: Array<[status: string, agoMs: number]>) {
  return specs.map(([status, agoMs]) => ({ status, startedAtMs: NOW - agoMs }))
}

describe('isWorkerFailing — the A2.3 per-worker predicate', () => {
  const base = { deadlineMs: HOUR, nowMs: NOW, lastSuccessMs: null }

  it('two consecutive failures + missed deadline = failing', () => {
    const v = isWorkerFailing({ ...base, runs: fleetRuns([['failure', 10 * MIN], ['failure', 25 * MIN]]) })
    expect(v).toEqual({ failing: true, streak: 2 })
  })

  it('a run that failed part of its work counts in the streak, alone or mixed with failures', () => {
    for (const second of ['partly-failed', 'failure']) {
      const v = isWorkerFailing({ ...base, runs: fleetRuns([['partly-failed', 10 * MIN], [second, 25 * MIN]]) })
      expect(v).toEqual({ failing: true, streak: 2 })
    }
  })

  it('the latest finished run says whether the worker is down or failing in part', () => {
    expect(latestRunPartlyFailed(fleetRuns([['running', MIN], ['partly-failed', 10 * MIN], ['failure', 25 * MIN]]), NOW)).toBe(true)
    expect(latestRunPartlyFailed(fleetRuns([['failure', 10 * MIN], ['partly-failed', 25 * MIN]]), NOW)).toBe(false)
    expect(latestRunPartlyFailed(fleetRuns([['running', WEDGED_RUNNING_MS + MIN], ['partly-failed', WEDGED_RUNNING_MS + 15 * MIN]]), NOW), 'a wedged run is down, not failing in part').toBe(false)
    expect(latestRunPartlyFailed([], NOW)).toBe(false)
  })

  it('a single failure never fires', () => {
    const v = isWorkerFailing({ ...base, runs: fleetRuns([['failure', 10 * MIN]]) })
    expect(v.failing).toBe(false)
  })

  it('SKIPPED resets the streak (ar-M12 — disable/re-enable must not resurrect old failures)', () => {
    const v = isWorkerFailing({
      ...base,
      runs: fleetRuns([['failure', 10 * MIN], ['skipped', 25 * MIN], ['failure', 40 * MIN], ['failure', 55 * MIN]]),
    })
    expect(v).toEqual({ failing: false, streak: 1 })
  })

  it('success resets the streak', () => {
    const v = isWorkerFailing({
      ...base,
      runs: fleetRuns([['failure', 10 * MIN], ['success', 25 * MIN], ['failure', 40 * MIN]]),
      lastSuccessMs: NOW - 25 * MIN,
    })
    expect(v.failing).toBe(false)
  })

  it('a WEDGED running row (older than 2× the dispatch budget) counts as a failure (ar-M12)', () => {
    const wedgedAgo = WEDGED_RUNNING_MS + MIN
    const v = isWorkerFailing({ ...base, runs: fleetRuns([['running', wedgedAgo], ['failure', wedgedAgo + 15 * MIN]]) })
    expect(v).toEqual({ failing: true, streak: 2 })
  })

  it('a FRESH running row is no evidence either way (skipped over, not reset)', () => {
    const v = isWorkerFailing({ ...base, runs: fleetRuns([['running', MIN], ['failure', 20 * MIN]]) })
    expect(v).toEqual({ failing: false, streak: 1 })
    const v2 = isWorkerFailing({
      ...base,
      runs: fleetRuns([['running', MIN], ['failure', 20 * MIN], ['failure', 35 * MIN]]),
    })
    expect(v2).toEqual({ failing: true, streak: 2 })
  })

  it('cadence-aware deadline: a success inside the deadline suppresses the page', () => {
    const runs = fleetRuns([['failure', 10 * MIN], ['failure', 25 * MIN]])
    const within = isWorkerFailing({ runs, deadlineMs: 18 * HOUR, nowMs: NOW, lastSuccessMs: NOW - 2 * HOUR })
    expect(within.failing).toBe(false)
    const missed = isWorkerFailing({ runs, deadlineMs: 18 * HOUR, nowMs: NOW, lastSuccessMs: NOW - 20 * HOUR })
    expect(missed.failing).toBe(true)
  })

  it('a deadline wider than the 8-day lookback can never be ESTABLISHED (ar-M14 residual)', () => {
    const weekly = isWorkerFailing({
      runs: fleetRuns([['failure', 10 * MIN], ['failure', DAY]]),
      deadlineMs: 21 * DAY,
      nowMs: NOW,
      lastSuccessMs: null,
    })
    expect(21 * DAY).toBeGreaterThan(FLEET_LOOKBACK_MS)
    expect(weekly.failing).toBe(false)
  })

  it('an unparseable cron (deadline null) never fires', () => {
    const v = isWorkerFailing({
      runs: fleetRuns([['failure', 10 * MIN], ['failure', 25 * MIN]]),
      deadlineMs: null,
      nowMs: NOW,
      lastSuccessMs: null,
    })
    expect(v.failing).toBe(false)
  })
})

function readerRun(
  agoMs: number,
  rowsAffected: number | null,
  status = 'success',
  coverage: SourceCoverageStatus | null = 'rows-arrived',
): ReaderRun {
  return {
    status,
    startedAtMs: NOW - agoMs,
    rowsAffected,
    sessionsProcessed: 5,
    errors: 0,
    sourceCoverage: coverage,
    newEventsSeen: 5,
  }
}

describe('decideAttributionStall (A2.2, ar-H2 — the UNIFIED streak semantic + ingest coverage)', () => {
  const STALL_MINUTES = 90

  it('pages (source-backlog) when the streak spans the window and the DCR received rows', () => {
    const runs = [readerRun(5 * MIN, 0), readerRun(35 * MIN, 0), readerRun(65 * MIN, 0), readerRun(95 * MIN, 0)]
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toEqual({ since: new Date(NOW - 95 * MIN).toISOString(), zeroRuns: 4, basis: 'source-backlog' })
  })

  function overnight(coverageAfter: SourceCoverageStatus = 'no-rows') {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 22; i += 1) {
      const ago = (5 + 5 * i) * MIN
      const isOverhang = i >= 20
      runs.push(readerRun(ago, 0, 'success', isOverhang ? 'rows-arrived' : coverageAfter))
    }
    runs.push(readerRun(115 * MIN, 7, 'success', 'rows-arrived'))
    runs.push(readerRun(120 * MIN, 0, 'success', 'no-rows'))
    return runs
  }

  it('does NOT page on the overnight replay: the rows-arrived runs sit inside the landing window', () => {
    const v = decideAttributionStall({ runs: overnight(), lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toBeNull()
  })

  it('still pages on a real outage: rows keep arriving past the landing window and nothing lands', () => {
    const v = decideAttributionStall({ runs: overnight('rows-arrived'), lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toMatchObject({ zeroRuns: 22, basis: 'source-backlog' })
  })

  it('does NOT page when the runs recorded that no usage was waiting, with a fresh bearer', () => {
    const v = decideAttributionStall({ runs: overnight('no-usage-waiting'), lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toBeNull()
  })

  it('pages when one run in that quiet streak found usage waiting', () => {
    const runs = overnight('no-usage-waiting')
    runs[3] = readerRun(20 * MIN, 0, 'success', 'rows-arrived')
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toMatchObject({ zeroRuns: 22, basis: 'source-backlog' })
  })

  it('pages when usage that arrived after the last landing is still unread 90 minutes on', () => {
    const landingStart = NOW - 100 * MIN
    const runs: ReaderRun[] = []
    for (let ago = 0; ago <= 95; ago += 5) {
      const sinceLanding = 100 - ago
      const foundUsage = sinceLanding === 10 || sinceLanding === 15
      runs.push({
        ...readerRun(ago * MIN, 0, 'success', foundUsage ? 'rows-arrived' : 'no-usage-waiting'),
        ...(foundUsage ? { usageNewestMs: landingStart + 1 * MIN } : {}),
      })
    }
    runs.push({ ...readerRun(100 * MIN, 12, 'success', 'rows-arrived'), finishedAtMs: landingStart + 20_000 })
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toMatchObject({ zeroRuns: 20, basis: 'source-backlog' })

    const before = runs.map((r) => (r.usageNewestMs == null ? r : { ...r, usageNewestMs: landingStart + 5_000 }))
    expect(
      decideAttributionStall({ runs: before, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES }),
    ).toBeNull()
  })

  it('still pages on a burst that arrived after the last landing and was never landed', () => {
    const runs = [
      readerRun(5 * MIN, 0, 'success', 'no-rows'),
      readerRun(35 * MIN, 0, 'success', 'no-rows'),
      readerRun(65 * MIN, 0, 'success', 'no-rows'),
      readerRun(100 * MIN, 0, 'success', 'rows-arrived'),
      readerRun(6 * HOUR, 3, 'success', 'rows-arrived'),
    ]
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toMatchObject({ zeroRuns: 4, basis: 'source-backlog' })
  })

  it('a streak ended by an unknown-outcome run keeps its evidence (an unknown is not a landing)', () => {
    const runs = [
      readerRun(5 * MIN, 0, 'success', 'no-rows'),
      readerRun(50 * MIN, 0, 'success', 'no-rows'),
      readerRun(95 * MIN, 0, 'success', 'rows-arrived'),
      readerRun(100 * MIN, null, 'failure', null),
      readerRun(4 * HOUR, 3, 'success', 'rows-arrived'),
    ]
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toMatchObject({ zeroRuns: 3, basis: 'source-backlog' })
  })

  it('a failed run between the landing and the overhang does not hide the landing', () => {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 21; i += 1) runs.push(readerRun((5 + 5 * i) * MIN, 0, 'success', i === 20 ? 'rows-arrived' : 'no-rows'))
    runs.push(readerRun(110 * MIN, null, 'failure', null))
    runs.push(readerRun(115 * MIN, 7, 'success', 'rows-arrived'))
    expect(zeroWriteStreak(runs)).toHaveLength(21)
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toBeNull()
  })

  it('a streak that fills the loaded history treats its oldest window as undeterminable', () => {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 40; i += 1) runs.push(readerRun((5 + 5 * i) * MIN, 0, 'success', i >= 38 ? 'rows-arrived' : 'no-rows'))
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toBeNull()
    const outage = runs.map((r, i) => (i < 38 ? { ...r, sourceCoverage: 'rows-arrived' as const } : r))
    expect(decideAttributionStall({ runs: outage, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })).toMatchObject({ basis: 'source-backlog' })
  })

  it('load ending on a failed run below the prefix with the landing unloaded does not page', () => {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 38; i += 1) runs.push(readerRun((5 + 5 * i) * MIN, 0, 'success', i >= 36 ? 'rows-arrived' : 'no-rows'))
    runs.push(readerRun(195 * MIN, null, 'failure', null))
    runs.push(readerRun(200 * MIN, 0, 'success', 'rows-arrived'))
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    expect(v).toBeNull()
  })

  it.each([
    ['inside the window (14:59 after)', 15 * MIN - 1000, null],
    ['exactly one window after (inclusive)', 15 * MIN, null],
    ['a run that started a few seconds late (15:03 after)', 15 * MIN + 3000, null],
    ['past the window and the start allowance', 16 * MIN + 1000, 'source-backlog'],
  ])('window boundary: a rows-arrived run %s the landing', (_l, afterMs, basis) => {
    const landingAgo = 120 * MIN
    const runs = [
      readerRun(5 * MIN, 0, 'success', 'no-rows'),
      readerRun(50 * MIN, 0, 'success', 'no-rows'),
      readerRun(landingAgo - afterMs, 0, 'success', 'rows-arrived'),
      readerRun(landingAgo, 6, 'success', 'rows-arrived'),
    ]
    const v = decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES })
    if (basis === null) expect(v).toBeNull()
    else expect(v).toMatchObject({ basis })
  })

  it('a LAPTOP LEFT ON is silent — bearer fresh, session selected, coverage no-rows', () => {
    const idle = [
      { status: 'success', startedAtMs: NOW - 5 * MIN, rowsAffected: 0, sessionsProcessed: 1, errors: 0, sourceCoverage: 'no-rows', newEventsSeen: 0 },
      { status: 'success', startedAtMs: NOW - 35 * MIN, rowsAffected: 0, sessionsProcessed: 1, errors: 0, sourceCoverage: 'no-rows', newEventsSeen: 0 },
      { status: 'success', startedAtMs: NOW - 95 * MIN, rowsAffected: 0, sessionsProcessed: 1, errors: 0, sourceCoverage: 'no-rows', newEventsSeen: 0 },
    ] as ReaderRun[]
    expect(
      decideAttributionStall({ runs: idle, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES }),
    ).toBeNull()
  })

  it('still pages when the DCR received rows the joiner did not land — one run in the streak is enough', () => {
    const working = [
      { status: 'success', startedAtMs: NOW - 5 * MIN, rowsAffected: 0, sessionsProcessed: 1, errors: 0, sourceCoverage: 'no-rows', newEventsSeen: 0 },
      { status: 'success', startedAtMs: NOW - 35 * MIN, rowsAffected: 0, sessionsProcessed: 1, errors: 0, sourceCoverage: 'rows-arrived', newEventsSeen: 3 },
      { status: 'success', startedAtMs: NOW - 95 * MIN, rowsAffected: 0, sessionsProcessed: 1, errors: 0, sourceCoverage: 'no-rows', newEventsSeen: 0 },
    ] as ReaderRun[]
    expect(
      decideAttributionStall({ runs: working, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES }),
    ).toEqual({ since: new Date(NOW - 95 * MIN).toISOString(), zeroRuns: 3, basis: 'source-backlog' })
  })

  it('coverage UNKNOWN + bearer fresh → bearer fallback (coverage-unknown-bearer-fresh)', () => {
    const runs = [readerRun(5 * MIN, 0, 'success', 'unknown'), readerRun(35 * MIN, 0, 'success', 'unknown'), readerRun(95 * MIN, 0, 'success', 'unknown')]
    expect(
      decideAttributionStall({ runs, lastFleetEmitMs: NOW - 10 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES }),
    ).toEqual({ since: new Date(NOW - 95 * MIN).toISOString(), zeroRuns: 3, basis: 'coverage-unknown-bearer-fresh' })
  })

  it('coverage UNKNOWN + bearer STALE → silent (the deploy-transition / probe-down + idle case)', () => {
    const runs = [readerRun(5 * MIN, 0, 'success', 'unknown'), readerRun(35 * MIN, 0, 'success', 'unknown'), readerRun(95 * MIN, 0, 'success', 'unknown')]
    expect(
      decideAttributionStall({ runs, lastFleetEmitMs: NOW - 3 * HOUR, nowMs: NOW, stallMinutes: STALL_MINUTES }),
    ).toBeNull()
  })

  it('coverage NO-ROWS fires nothing even with a fresh bearer (the closed false positive)', () => {
    const runs = [readerRun(5 * MIN, 0, 'success', 'no-rows'), readerRun(35 * MIN, 0, 'success', 'no-rows'), readerRun(95 * MIN, 0, 'success', 'no-rows')]
    expect(
      decideAttributionStall({ runs, lastFleetEmitMs: NOW - 1 * MIN, nowMs: NOW, stallMinutes: STALL_MINUTES }),
    ).toBeNull()
  })

  it('a real BACKLOG with a STALE bearer now pages (design §4.4: coverage is primary)', () => {
    const runs = [readerRun(5 * MIN, 0, 'success', 'rows-arrived'), readerRun(35 * MIN, 0, 'success', 'rows-arrived'), readerRun(95 * MIN, 0, 'success', 'rows-arrived')]
    expect(
      decideAttributionStall({ runs, lastFleetEmitMs: NOW - 3 * HOUR, nowMs: NOW, stallMinutes: STALL_MINUTES }),
    ).toEqual({ since: new Date(NOW - 95 * MIN).toISOString(), zeroRuns: 3, basis: 'source-backlog' })
  })

  it('a row-writing run breaks the streak; a streak narrower than the window withholds', () => {
    expect(
      decideAttributionStall({
        runs: [readerRun(5 * MIN, 0), readerRun(20 * MIN, 42), readerRun(95 * MIN, 0)],
        lastFleetEmitMs: NOW - 10 * MIN,
        nowMs: NOW,
        stallMinutes: STALL_MINUTES,
      }),
    ).toBeNull()
    expect(
      decideAttributionStall({
        runs: [readerRun(5 * MIN, 0), readerRun(20 * MIN, 0)],
        lastFleetEmitMs: NOW - 10 * MIN,
        nowMs: NOW,
        stallMinutes: STALL_MINUTES,
      }),
    ).toBeNull()
  })

  it('a FAILED zero-row run does NOT break the streak (unified semantic, A2.2)', () => {
    const v = decideAttributionStall({
      runs: [readerRun(5 * MIN, 0, 'failure'), readerRun(35 * MIN, 0), readerRun(95 * MIN, 0)],
      lastFleetEmitMs: NOW - 10 * MIN,
      nowMs: NOW,
      stallMinutes: STALL_MINUTES,
    })
    expect(v).toEqual({ since: new Date(NOW - 95 * MIN).toISOString(), zeroRuns: 3, basis: 'source-backlog' })
  })

  it('a PURE-FAILURE streak never fires — that is the worker-fleet lane, not a stall', () => {
    const v = decideAttributionStall({
      runs: [readerRun(5 * MIN, 0, 'failure'), readerRun(35 * MIN, 0, 'failure'), readerRun(95 * MIN, 0, 'failure')],
      lastFleetEmitMs: NOW - 10 * MIN,
      nowMs: NOW,
      stallMinutes: STALL_MINUTES,
    })
    expect(v).toBeNull()
  })
})

const REMIND = 6 * HOUR
const delivered = (severity: 'critical' | 'warning', lastSentAgoMs: number): ConditionState => ({
  severity,
  activeRuns: 3,
  delivered: true,
  lastSentAtMs: NOW - lastSentAgoMs,
  clearRuns: 0,
})

const CRIT: ConditionObservation = { severity: 'critical', reason: 'probe-timeout' }
const WARN: ConditionObservation = { severity: 'warning', reason: 'items-aged' }

function persistedState(a: ReturnType<typeof decideConditionAction>) {
  expect(a.type).toBe('persist')
  return (a as Extract<typeof a, { type: 'persist' }>).state
}

describe('decideConditionAction — the A3 step', () => {
  it('a delivered state stored before channelDelivered existed resolves it at its OWN severity, so a later drop to warning still pushes the all-clear', () => {
    const legacy = { severity: 'critical', activeRuns: 4, delivered: true, lastSentAtMs: NOW, clearRuns: 0 } as const
    const a = decideConditionAction(legacy, WARN, NOW + 15 * MIN, REMIND)
    expect('state' in a && (a as { state: { channelDelivered?: boolean } }).state.channelDelivered).toBe(true)
  })

  it('CRITICAL is two-run damped like a warning (D3): one observation persists, two send', () => {
    const first = decideConditionAction(null, CRIT, NOW, REMIND)
    expect(first.type).toBe('persist')
    expect(persistedState(first).activeRuns).toBe(1)

    const second = decideConditionAction(persistedState(first), CRIT, NOW + 15 * MIN, REMIND)
    expect(second).toMatchObject({ type: 'send', kind: 'alert', transition: 'critical→critical' })
  })

  it('WARNING takes two-run damping', () => {
    const first = decideConditionAction(null, WARN, NOW, REMIND)
    expect(first.type).toBe('persist')
    const firstState = persistedState(first)
    expect(firstState.activeRuns).toBe(1)
    const second = decideConditionAction(firstState, WARN, NOW + 15 * MIN, REMIND)
    expect(second).toMatchObject({ type: 'send', kind: 'alert', transition: 'warning→warning' })
  })

  it('ESCALATION warning→critical on a DELIVERED condition notifies immediately (ar-M15, unchanged by D3)', () => {
    const a = decideConditionAction(delivered('warning', 2 * MIN), CRIT, NOW, REMIND)
    expect(a).toMatchObject({ type: 'send', kind: 'alert', transition: 'warning→critical' })
  })

  it('a delivered condition reminds only when the cadence elapses', () => {
    const early = decideConditionAction(delivered('critical', 3 * HOUR), CRIT, NOW, REMIND)
    expect(early.type).toBe('persist')
    const due = decideConditionAction(delivered('critical', 7 * HOUR), CRIT, NOW, REMIND)
    expect(due).toMatchObject({ type: 'send', kind: 'reminder' })
  })

  it('an UNDELIVERED condition retries every run at the SAME severity (a failed POST left it retryable, ar-M16)', () => {
    const failedOnce: ConditionState = { severity: 'critical', activeRuns: 1, delivered: false, lastSentAtMs: null, clearRuns: 0 }
    const a = decideConditionAction(failedOnce, CRIT, NOW, REMIND)
    expect(a).toMatchObject({ type: 'send', kind: 'alert' })
  })

  it('damping is SEVERITY-SCOPED: an undelivered critical easing to warning restarts the two-run count', () => {
    const undeliveredCritical: ConditionState = { severity: 'critical', activeRuns: 1, delivered: false, lastSentAtMs: null, clearRuns: 0 }
    const first = decideConditionAction(undeliveredCritical, WARN, NOW, REMIND)
    expect(first.type).toBe('persist')
    const firstState = persistedState(first)
    expect(firstState).toMatchObject({ severity: 'warning', activeRuns: 1 })
    const second = decideConditionAction(firstState, WARN, NOW + 15 * MIN, REMIND)
    expect(second).toMatchObject({ type: 'send', kind: 'alert', transition: 'warning→warning' })
  })

  it('an UNANNOUNCED warning hardening to critical is damped one more tick (D3)', () => {
    const dampedWarning: ConditionState = { severity: 'warning', activeRuns: 1, delivered: false, lastSentAtMs: null, clearRuns: 0 }
    const held = decideConditionAction(dampedWarning, CRIT, NOW, REMIND)
    expect(held.type).toBe('persist')
    expect(persistedState(held)).toMatchObject({ severity: 'critical', activeRuns: 1, delivered: false })
    const next = decideConditionAction(persistedState(held), CRIT, NOW + 15 * MIN, REMIND)
    expect(next).toMatchObject({ type: 'send', kind: 'alert', transition: 'critical→critical' })
  })

  it('recovery is DELIVERED-only and needs one full clear run (ar-M15, unchanged by D3)', () => {
    const flap: ConditionState = { severity: 'warning', activeRuns: 1, delivered: false, lastSentAtMs: null, clearRuns: 0 }
    expect(decideConditionAction(flap, null, NOW, REMIND).type).toBe('delete-silent')
    const firstClear = decideConditionAction(delivered('critical', HOUR), null, NOW, REMIND)
    expect(firstClear.type).toBe('persist')
    const marked = persistedState(firstClear)
    expect(marked.clearRuns).toBe(1)
    const secondClear = decideConditionAction(marked, null, NOW + 15 * MIN, REMIND)
    expect(secondClear).toMatchObject({ type: 'send-recovery', transition: 'critical→recovered' })
  })

  it('no state + no observation = nothing', () => {
    expect(decideConditionAction(null, null, NOW, REMIND).type).toBe('none')
  })
})
