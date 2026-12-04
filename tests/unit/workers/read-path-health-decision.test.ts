import { describe, it, expect } from 'vitest'
import {
  decideReadPathAlert,
  hasWorkEvidenceCoverage,
  zeroWriteStreak,
  streakSourceCoverage,
  lastLandingBeforeStreak,
  type ReaderRun,
  type DecideInput,
} from '../../../server/workers/read-path-health'
import type { SourceCoverageStatus } from '../../../server/azure/dcr-metrics'

const NOW = new Date('2026-06-20T12:00:00Z').getTime()
const MIN = 60 * 1000
const HOUR = 60 * MIN

function run(
  rows: number | null,
  agoMs: number,
  coverage: SourceCoverageStatus | null = 'rows-arrived',
  opts: { status?: string; sessionsProcessed?: number | null; errors?: number | null; newEventsSeen?: number | null } = {},
): ReaderRun {
  return {
    status: opts.status ?? 'success',
    startedAtMs: NOW - agoMs,
    rowsAffected: rows,
    sessionsProcessed: opts.sessionsProcessed ?? 5,
    errors: opts.errors ?? 0,
    sourceCoverage: coverage,
    newEventsSeen: opts.newEventsSeen ?? 5,
  }
}

function base(overrides: Partial<DecideInput>): DecideInput {
  return {
    runs: [],
    lastFleetEmitMs: NOW - 5 * MIN,
    nowMs: NOW,
    ...overrides,
  }
}

describe('zeroWriteStreak / streakSourceCoverage — the shared streak + coverage helpers', () => {
  it('zeroWriteStreak takes the consecutive top zero-write runs; a >0 or null ends it', () => {
    expect(zeroWriteStreak([run(0, MIN), run(0, 2 * MIN), run(7, 3 * MIN)]).length).toBe(2)
    expect(zeroWriteStreak([run(null, MIN), run(0, 2 * MIN)]).length).toBe(0)
    expect(zeroWriteStreak([run(0, MIN), run(0, 2 * MIN), run(0, 3 * MIN)]).length).toBe(3)
  })

  const OLD_LANDING = NOW - 4 * HOUR

  it('streakSourceCoverage: rows-arrived wins over no-rows wins over unknown', () => {
    expect(streakSourceCoverage([run(0, MIN, 'no-rows'), run(0, 2 * MIN, 'rows-arrived')], OLD_LANDING)).toBe('rows-arrived')
    expect(streakSourceCoverage([run(0, MIN, 'no-rows'), run(0, 2 * MIN, null)], OLD_LANDING)).toBe('no-rows')
    expect(streakSourceCoverage([run(0, MIN, null), run(0, 2 * MIN, null)], OLD_LANDING)).toBe('unknown')
    expect(streakSourceCoverage([], OLD_LANDING)).toBe('unknown')
  })

  it('with no loaded landing, the oldest probe window of the streak is not evidence', () => {
    expect(streakSourceCoverage([run(0, MIN, 'rows-arrived')])).toBe('no-rows')
    expect(streakSourceCoverage([run(0, MIN, 'rows-arrived'), run(0, 30 * MIN, 'no-rows')])).toBe('rows-arrived')
    expect(streakSourceCoverage([run(0, MIN, 'no-rows'), run(0, 30 * MIN, 'rows-arrived')])).toBe('no-rows')
  })

  it('hasWorkEvidenceCoverage is true only for a rows-arrived streak', () => {
    expect(hasWorkEvidenceCoverage([run(0, MIN, 'rows-arrived')], OLD_LANDING)).toBe(true)
    expect(hasWorkEvidenceCoverage([run(0, MIN, 'no-rows')], OLD_LANDING)).toBe(false)
    expect(hasWorkEvidenceCoverage([run(0, MIN, null)], OLD_LANDING)).toBe(false)
  })
})

describe('STALL work evidence must postdate the last landing (the overnight flap)', () => {
  function overnight(coverageAfter: SourceCoverageStatus = 'no-rows'): ReaderRun[] {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 22; i += 1) runs.push(run(0, (5 + 5 * i) * MIN, i >= 20 ? 'rows-arrived' : coverageAfter))
    runs.push(run(7, 115 * MIN, 'rows-arrived'))
    runs.push(run(0, 120 * MIN, 'no-rows'))
    return runs
  }

  it('does not fire on the overnight replay', () => {
    expect(decideReadPathAlert(base({ runs: overnight() }))).toEqual({ fire: false, reason: null })
  })

  it('fires when rows keep arriving past the landing window', () => {
    expect(decideReadPathAlert(base({ runs: overnight('rows-arrived') }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })

  it('a streak of nothing but explained samples is quiet, not unknown (no bearer fallback)', () => {
    const runs = [run(0, 5 * MIN), run(0, 10 * MIN), run(0, 15 * MIN), run(6, 18 * MIN)]
    expect(streakSourceCoverage(zeroWriteStreak(runs), lastLandingBeforeStreak(runs, zeroWriteStreak(runs)))).toBe('no-rows')
    expect(decideReadPathAlert(base({ runs, lastFleetEmitMs: NOW - 2 * MIN }))).toEqual({ fire: false, reason: null })
    const unmeasured = [run(0, 5 * MIN, null), run(0, 10 * MIN, null), run(0, 15 * MIN, null), run(6, 18 * MIN)]
    expect(streakSourceCoverage(zeroWriteStreak(unmeasured), NOW - 18 * MIN)).toBe('unknown')
  })

  it('lastLandingBeforeStreak: the nearest landing below the streak, past unknown and zero runs', () => {
    const landed = [run(0, 5 * MIN), run(0, 10 * MIN), run(4, 15 * MIN)]
    expect(lastLandingBeforeStreak(landed, zeroWriteStreak(landed))).toBe(NOW - 15 * MIN)
    const pastFailure = [run(0, 5 * MIN), run(null, 10 * MIN, null, { status: 'failure' }), run(0, 15 * MIN), run(4, 20 * MIN)]
    expect(lastLandingBeforeStreak(pastFailure, zeroWriteStreak(pastFailure))).toBe(NOW - 20 * MIN)
    const noLanding = [run(0, 5 * MIN), run(0, 10 * MIN)]
    expect(lastLandingBeforeStreak(noLanding, zeroWriteStreak(noLanding))).toBeNull()
  })

  it('load ending on a failed run below the prefix, landing unloaded: oldest window is not evidence', () => {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 18; i += 1) runs.push(run(0, (5 + 5 * i) * MIN, i >= 16 ? 'rows-arrived' : 'no-rows'))
    runs.push(run(null, 95 * MIN, null, { status: 'failure' }))
    runs.push(run(0, 100 * MIN, 'rows-arrived'))
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })

  it('a streak filling the loaded history (landing not loaded): oldest window is not evidence', () => {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 20; i += 1) runs.push(run(0, (5 + 5 * i) * MIN, i >= 18 ? 'rows-arrived' : 'no-rows'))
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })
})

describe('issue 694 — rows that are not token usage are not a stall', () => {
  function quietHalfHour(coverage: SourceCoverageStatus): ReaderRun[] {
    const runs: ReaderRun[] = []
    for (let i = 0; i < 7; i += 1) runs.push(run(0, (5 + 5 * i) * MIN, coverage, { sessionsProcessed: 20, newEventsSeen: 0 }))
    runs.push(run(32, 40 * MIN, 'rows-arrived', { sessionsProcessed: 20, newEventsSeen: 32 }))
    return runs
  }

  it('the Dev episode does not fire once the runs record that no usage was waiting', () => {
    expect(decideReadPathAlert(base({ runs: quietHalfHour('no-usage-waiting') }))).toEqual({ fire: false, reason: null })
  })

  it('MUTATION PROOF: the same history fires if those runs still say rows-arrived', () => {
    expect(decideReadPathAlert(base({ runs: quietHalfHour('rows-arrived') }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })

  it('is a MEASURED quiet, not unknown: a fresh bearer must not page through the fallback', () => {
    expect(streakSourceCoverage(quietHalfHour('no-usage-waiting').slice(0, 7), NOW - 40 * MIN)).toBe('no-rows')
    expect(hasWorkEvidenceCoverage(quietHalfHour('no-usage-waiting').slice(0, 7), NOW - 40 * MIN)).toBe(false)
  })

  it('ONE run in the quiet streak that found usage waiting still fires', () => {
    const runs = quietHalfHour('no-usage-waiting')
    runs[2] = run(0, 15 * MIN, 'rows-arrived', { sessionsProcessed: 20, newEventsSeen: 0 })
    expect(decideReadPathAlert(base({ runs }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })
})

describe('issue 694 — usage that arrived AFTER the last landing is not that landing\'s leftovers', () => {
  const landingStart = NOW - 25 * MIN
  const landingEnd = landingStart + 20_000
  function stuckAfterLanding(usageReadableAt: number | null): ReaderRun[] {
    const usage = (agoMin: number): ReaderRun => ({
      ...run(0, agoMin * MIN, 'rows-arrived', { sessionsProcessed: 20, newEventsSeen: 0 }),
      usageNewestMs: usageReadableAt,
    })
    return [
      run(0, 0 * MIN, 'no-usage-waiting', { sessionsProcessed: 20, newEventsSeen: 0 }),
      run(0, 5 * MIN, 'no-usage-waiting', { sessionsProcessed: 20, newEventsSeen: 0 }),
      usage(10),
      usage(15),
      run(0, 20 * MIN, 'no-usage-waiting', { sessionsProcessed: 20, newEventsSeen: 0 }),
      { ...run(32, 25 * MIN, 'rows-arrived', { sessionsProcessed: 20, newEventsSeen: 32 }), finishedAtMs: landingEnd },
    ]
  }

  it('fires: the waiting usage became readable a minute after the landing finished', () => {
    expect(decideReadPathAlert(base({ runs: stuckAfterLanding(landingStart + 1 * MIN) }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })

  it('stays quiet when that usage became readable BEFORE the landing finished: the landing may have written it', () => {
    expect(decideReadPathAlert(base({ runs: stuckAfterLanding(landingStart + 10_000) }))).toEqual({
      fire: false,
      reason: null,
    })
  })

  it('stays quiet when the run did not say when the usage became readable (the discount stands)', () => {
    expect(decideReadPathAlert(base({ runs: stuckAfterLanding(null) }))).toEqual({ fire: false, reason: null })
  })

  it('stays quiet when the landing run\'s finish was not recorded (the discount stands)', () => {
    const runs = stuckAfterLanding(landingStart + 1 * MIN)
    runs[runs.length - 1] = run(32, 25 * MIN, 'rows-arrived', { sessionsProcessed: 20, newEventsSeen: 32 })
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })
})

describe('decideReadPathAlert — healthy', () => {
  it('does NOT fire when recent runs are writing rows', () => {
    const runs = [run(12, 2 * MIN), run(8, 17 * MIN), run(20, 32 * MIN)]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })

  it('does NOT fire on an empty ledger (fresh deploy, no runs yet)', () => {
    expect(decideReadPathAlert(base({ runs: [] }))).toEqual({ fire: false, reason: null })
  })
})

describe('decideReadPathAlert — STALL', () => {
  it('fires stall: a zero-write streak WHILE the DCR received rows (coverage rows-arrived)', () => {
    const runs = [run(0, 2 * MIN, 'rows-arrived'), run(0, 17 * MIN, 'rows-arrived'), run(0, 32 * MIN, 'rows-arrived')]
    expect(decideReadPathAlert(base({ runs }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })

  it('REGRESSION (case A): idle open editor — bearer FRESH, session selected, coverage no-rows — does NOT fire', () => {
    const idle = [
      run(0, 2 * MIN, 'no-rows', { sessionsProcessed: 1, newEventsSeen: 0 }),
      run(0, 17 * MIN, 'no-rows', { sessionsProcessed: 1, newEventsSeen: 0 }),
      run(0, 32 * MIN, 'no-rows', { sessionsProcessed: 1, newEventsSeen: 0 }),
    ]
    expect(decideReadPathAlert(base({ runs: idle }))).toEqual({ fire: false, reason: null })
  })

  it('a STUCK reader — same laptop, but one run in the streak saw rows arrive — fires', () => {
    const stuck = [
      run(0, 2 * MIN, 'no-rows', { sessionsProcessed: 1, newEventsSeen: 0 }),
      run(0, 17 * MIN, 'rows-arrived', { sessionsProcessed: 1 }),
      run(0, 32 * MIN, 'no-rows', { sessionsProcessed: 1, newEventsSeen: 0 }),
      run(9, 4 * HOUR, 'rows-arrived'),
    ]
    expect(decideReadPathAlert(base({ runs: stuck }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })

  it('coverage UNKNOWN + bearer FRESH → fires on the bearer FALLBACK (fails toward paging)', () => {
    const runs = [run(0, 2 * MIN, 'unknown'), run(0, 17 * MIN, 'unknown'), run(0, 32 * MIN, 'unknown')]
    expect(decideReadPathAlert(base({ runs, lastFleetEmitMs: NOW - 10 * MIN }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'coverage-unknown-bearer-fresh',
    })
  })

  it('coverage UNKNOWN + bearer STALE → does NOT fire (nothing says there is work)', () => {
    const runs = [run(0, 2 * MIN, 'unknown'), run(0, 17 * MIN, 'unknown'), run(0, 32 * MIN, 'unknown')]
    expect(decideReadPathAlert(base({ runs, lastFleetEmitMs: NOW - 3 * HOUR }))).toEqual({
      fire: false,
      reason: null,
    })
  })

  it('coverage NO-ROWS never fires, even with a fresh bearer', () => {
    const runs = [run(0, 2 * MIN, 'no-rows'), run(0, 17 * MIN, 'no-rows'), run(0, 32 * MIN, 'no-rows')]
    expect(decideReadPathAlert(base({ runs, lastFleetEmitMs: NOW - 1 * MIN }))).toEqual({
      fire: false,
      reason: null,
    })
  })

  it('DEPLOY TRANSITION: a streak of pre-probe runs (coverage null) + bearer fresh → bearer fallback fires', () => {
    const preDeploy = [run(0, 2 * MIN, null), run(0, 17 * MIN, null), run(0, 32 * MIN, null)]
    expect(decideReadPathAlert(base({ runs: preDeploy, lastFleetEmitMs: NOW - 10 * MIN }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'coverage-unknown-bearer-fresh',
    })
    const mixed = [run(0, 2 * MIN, 'rows-arrived'), run(0, 17 * MIN, null), run(0, 32 * MIN, null)]
    expect(decideReadPathAlert(base({ runs: mixed }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })

  it('HIGH regression: a SUSTAINED outage keeps firing (does NOT auto-resolve mid-outage)', () => {
    const runs = [
      run(0, 5 * MIN, 'no-rows', { newEventsSeen: 0 }),
      run(0, 20 * MIN, 'no-rows', { newEventsSeen: 0 }),
      run(0, 35 * MIN, 'no-rows', { newEventsSeen: 0 }),
      run(0, 3 * HOUR, 'rows-arrived'),
      run(9, 5 * HOUR, 'rows-arrived'),
    ]
    expect(decideReadPathAlert(base({ runs, lastFleetEmitMs: NOW - 3 * HOUR }))).toEqual({
      fire: true,
      reason: 'stall',
      coverageBasis: 'source-backlog',
    })
  })

  it('recovery: the alert stops ONLY when rows actually start landing again', () => {
    const runs = [run(17, 2 * MIN, 'rows-arrived'), run(0, 20 * MIN, 'rows-arrived'), run(0, 35 * MIN, 'rows-arrived')]
    expect(decideReadPathAlert(base({ runs, lastFleetEmitMs: NOW - 10 * MIN }))).toEqual({ fire: false, reason: null })
  })

  it('does NOT fire with only 2 zero-write runs (needs >=3), even coverage rows-arrived', () => {
    const runs = [run(0, 2 * MIN, 'rows-arrived'), run(0, 17 * MIN, 'rows-arrived'), run(7, 32 * MIN)]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })

  it('a null rows_affected at the top breaks the zero-streak (unknown != zero)', () => {
    const runs = [run(null, 2 * MIN, 'rows-arrived'), run(0, 17 * MIN, 'rows-arrived'), run(0, 32 * MIN, 'rows-arrived')]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })
})

describe('decideReadPathAlert — ALL-FAULT (unchanged: covers the errored-every-session run)', () => {
  it('fires all-fault: errors == sessionsProcessed (>= floor) on the latest run', () => {
    const runs = [run(0, 2 * MIN, 'rows-arrived', { sessionsProcessed: 4, errors: 4 }), run(10, 17 * MIN)]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: true, reason: 'all-fault' })
  })

  it('LOW: does NOT fire all-fault on a single flaky session', () => {
    const runs = [run(3, 2 * MIN, 'rows-arrived', { sessionsProcessed: 1, errors: 1 })]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })

  it('all-fault takes precedence over stall when both would trip', () => {
    const runs = [
      run(0, 2 * MIN, 'rows-arrived', { sessionsProcessed: 5, errors: 5 }),
      run(0, 17 * MIN, 'rows-arrived'),
      run(0, 32 * MIN, 'rows-arrived'),
    ]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: true, reason: 'all-fault' })
  })

  it('counts the devices the run STARTED: every started device failed, the deadline left the rest unstarted', () => {
    const wedged = { ...run(0, 2 * MIN, 'rows-arrived', { sessionsProcessed: 120, errors: 6 }), devicesAttempted: 6 }
    expect(decideReadPathAlert(base({ runs: [wedged] }))).toEqual({ fire: true, reason: 'all-fault' })
    const partial = { ...wedged, errors: 5 }
    expect(decideReadPathAlert(base({ runs: [partial, run(10, 17 * MIN)] }))).toEqual({ fire: false, reason: null })
  })
})

describe('decideReadPathAlert — NO-SUCCESS (unchanged: covers a throwing reader)', () => {
  it('fires no-success: newest success older than 30 min, thrown failures on top', () => {
    const runs: ReaderRun[] = [
      { status: 'failure', startedAtMs: NOW - 2 * MIN, rowsAffected: null, sessionsProcessed: null, errors: null, sourceCoverage: null, newEventsSeen: null },
      { status: 'failure', startedAtMs: NOW - 17 * MIN, rowsAffected: null, sessionsProcessed: null, errors: null, sourceCoverage: null, newEventsSeen: null },
      run(10, 40 * MIN),
    ]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: true, reason: 'no-success' })
  })

  it('does NOT fire no-success when a success is within 30 min', () => {
    const runs: ReaderRun[] = [
      { status: 'failure', startedAtMs: NOW - 2 * MIN, rowsAffected: null, sessionsProcessed: null, errors: null, sourceCoverage: null, newEventsSeen: null },
      run(10, 20 * MIN),
    ]
    expect(decideReadPathAlert(base({ runs }))).toEqual({ fire: false, reason: null })
  })
})
