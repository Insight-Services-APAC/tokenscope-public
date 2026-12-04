import { describe, it, expect } from 'vitest'
import { WORKERS } from '../../../server/workers/registry'
import { WORKER_LABELS, workerLabel, describeCron, scheduleInWords } from '../../../shared/workers/worker-labels'

describe('worker labels', () => {
  it('every registered worker has a plain name and a one-line summary', () => {
    const missing = WORKERS.filter((w) => !workerLabel(w.name)).map((w) => w.name)
    expect(missing).toEqual([])
  })

  it('has no label for a worker that is not registered', () => {
    const names = new Set(WORKERS.map((w) => w.name))
    expect(Object.keys(WORKER_LABELS).filter((n) => !names.has(n))).toEqual([])
  })

  it('keeps names and summaries free of code names, cron and developer words', () => {
    for (const [name, l] of Object.entries(WORKER_LABELS)) {
      expect(l.title.trim(), name).not.toBe('')
      expect(l.summary.trim().endsWith('.'), name).toBe(true)
      expect(l.title + l.summary, name).not.toMatch(/cost centre|—|\bcron\b|\bmig \d|\bpreview\b/i)
    }
  })

  it('reads every registered schedule in words', () => {
    for (const w of WORKERS) {
      expect(describeCron(w.recommendedCron), `${w.name} ${w.recommendedCron}`).not.toBeNull()
    }
  })

  it('words the shapes the registry uses', () => {
    expect(describeCron('*/15 * * * *')).toBe('Every 15 minutes')
    expect(describeCron('*/5 * * * *')).toBe('Every 5 minutes')
    expect(describeCron('0 * * * *')).toBe('Every hour')
    expect(describeCron('17 * * * *')).toBe('Every hour')
    expect(describeCron('0 */6 * * *')).toBe('Every 6 hours')
    expect(describeCron('0 */1 * * *')).toBe('Every hour')
    expect(describeCron('40 2 * * *')).toBe('Daily at 02:40 UTC')
    expect(describeCron('50 23 * * 0')).toBe('Weekly on Sunday at 23:50 UTC')
    expect(describeCron('0 4 1 * *')).toBe('Monthly on the 1st at 04:00 UTC')
    expect(describeCron('7,22,37,52 * * * *')).toBe('Every 15 minutes')
  })

  it('falls back to the raw line, never a wrong sentence', () => {
    expect(describeCron('1-5 * * * *')).toBeNull()
    expect(scheduleInWords('1-5 * * * *')).toBe('On schedule (1-5 * * * *)')
    expect(scheduleInWords(null)).toBe('Not scheduled')
  })
})
