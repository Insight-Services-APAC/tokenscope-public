// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  parseReportQuery,
  buildReportQuery,
  REPORT_STATE_KEYS,
  WINDOW_STATE_KEYS,
} from '../../../app/composables/useReportState'

describe('report state: the drivers axis rides the URL', () => {
  it('parses a well-formed axis and drops anything else', () => {
    expect(parseReportQuery({ scope: 'region', axis: 'project-type' }).axis).toBe('project-type')
    expect(parseReportQuery({ scope: 'region', axis: 'activity' }).axis).toBe('activity')
    for (const axis of ['', 'Has Space', '1abc', 'x'.repeat(40), '../etc']) {
      expect(parseReportQuery({ scope: 'region', axis }).axis, axis).toBeUndefined()
    }
  })

  it('round-trips through buildReportQuery and stays out of a clean URL', () => {
    const s = parseReportQuery({ scope: 'region', axis: 'activity' })
    expect(buildReportQuery(s)).toEqual({ scope: 'region', axis: 'activity' })
    expect(parseReportQuery(buildReportQuery(s))).toEqual(s)
    expect(buildReportQuery(parseReportQuery({ scope: 'region' }))).toEqual({ scope: 'region' })
  })

  it('is a report key but not a window key, so a scope switch can clear it', () => {
    expect(REPORT_STATE_KEYS).toContain('axis')
    expect(WINDOW_STATE_KEYS).not.toContain('axis')
  })
})
