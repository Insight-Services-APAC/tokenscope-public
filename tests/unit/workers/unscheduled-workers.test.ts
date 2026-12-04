import { describe, it, expect } from 'vitest'
import { UNSCHEDULED_WORKERS, isWorkerScheduled, unscheduledReason, unscheduledSentenceProblem } from '../../../shared/workers/unscheduled'
import { WORKERS } from '../../../server/workers/registry'

describe('UNSCHEDULED_WORKERS', () => {
  it('every entry names a REGISTERED worker (no ghosts)', () => {
    const registered = new Set(WORKERS.map((w) => w.name))
    const ghosts = Object.keys(UNSCHEDULED_WORKERS).filter((n) => !registered.has(n))
    expect(ghosts, `unscheduled list references workers that do not exist: ${ghosts.join(', ')}`).toEqual([])
  })

  it('every entry carries a non-empty REASON, not a bare marker', () => {
    for (const [name, reason] of Object.entries(UNSCHEDULED_WORKERS)) {
      expect(reason.trim().length, `${name} has no recorded reason for being unscheduled`).toBeGreaterThan(10)
    }
  })

  it('every entry is a plain sentence, with no env var, issue number or section sign', () => {
    for (const [name, reason] of Object.entries(UNSCHEDULED_WORKERS)) {
      expect(unscheduledSentenceProblem(reason), name).toBeNull()
    }
  })

  it('the sentence check fails for a worker with no sentence or developer text (negative control)', () => {
    expect(unscheduledSentenceProblem('')).toBe('no sentence')
    expect(unscheduledSentenceProblem(null)).toBe('no sentence')
    expect(unscheduledSentenceProblem('no-op until LEDGER_ARCHIVE_ENABLED; blocked on an unbuilt thing')).not.toBeNull()
    expect(unscheduledSentenceProblem('Off. Waits for issue 699 to be built.')).toBe('developer text')
    expect(unscheduledSentenceProblem('Off. Not archived yet \u2014 this turns on later.')).toBe('developer text')
    expect(unscheduledSentenceProblem('Off. Old usage records are not archived; this is not available yet.')).toBeNull()
  })

  it('isWorkerScheduled is false for listed workers and true otherwise', () => {
    for (const name of Object.keys(UNSCHEDULED_WORKERS)) {
      expect(isWorkerScheduled(name), `${name} is listed as unscheduled`).toBe(false)
    }
    const listed = new Set(Object.keys(UNSCHEDULED_WORKERS))
    for (const w of WORKERS.filter((w) => !listed.has(w.name))) {
      expect(isWorkerScheduled(w.name), `${w.name} is not listed, so it must read as scheduled`).toBe(true)
    }
  })

  it('is a MEMBERSHIP test, not a validity check — an unknown name reads as scheduled', () => {
    expect(isWorkerScheduled('not-a-worker-at-all')).toBe(true)
    expect(unscheduledReason('not-a-worker-at-all')).toBeNull()
  })

  it('does not inherit prototype keys (a plain-object lookup guard)', () => {
    expect(isWorkerScheduled('constructor')).toBe(true)
    expect(isWorkerScheduled('toString')).toBe(true)
    expect(unscheduledReason('constructor')).toBeNull()
  })
})
