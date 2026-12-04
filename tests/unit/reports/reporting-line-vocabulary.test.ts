// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import {
  JOB_FUNCTION_FIELDS,
  JOB_FUNCTION_FIELD_LABELS,
  NOT_TIED_KEY,
  NO_JOB_FUNCTION_KEY,
  GUEST_ACCOUNTS_KEY,
  GUEST_ACCOUNTS_LABEL,
  GUEST_ACCOUNTS_NOTE,
  NOT_IN_DIRECTORY_KEY,
  NOT_MATCHED_KEY,
  NOT_MATCHED_LABEL,
  NOT_MATCHED_NOTE,
  NOT_IN_DIRECTORY_LABEL,
  NOT_IN_DIRECTORY_NOTE,
  NO_JOB_FUNCTION_LABEL,
  NO_JOB_FUNCTION_NOTE,
  OUTSIDE_SCOPE_KEY,
  OUTSIDE_SCOPE_LABEL,
  OUTSIDE_SCOPE_NOTE,
  REPORTING_LINE_AXES,
  REPORTING_LINE_AXIS_LABELS,
  REPORTING_LINE_BASIS,
  isJobFunctionField,
  isReportingLineAxis,
  ownSpendLabel,
} from '../../../shared/reports/reporting-line'

describe('reporting-line vocabulary', () => {
  it('names both axes and every directory field the job function may come from', () => {
    for (const a of REPORTING_LINE_AXES) expect(REPORTING_LINE_AXIS_LABELS[a]).toBeTruthy()
    for (const f of JOB_FUNCTION_FIELDS) expect(JOB_FUNCTION_FIELD_LABELS[f]).toBeTruthy()
  })

  it('the allowed fields match the database CHECK so a value the page offers is one the table accepts', async () => {
    const { readFileSync } = await import('node:fs')
    const sqlText = readFileSync(fileURLToPath(new URL('../../../drizzle/migrations/0213_reporting_lines.sql', import.meta.url)), 'utf8')
    const m = /job_function_field IN \(([^)]*)\)/.exec(sqlText)
    const inList = [...(m?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((x) => x[1])
    expect(inList).toEqual([...JOB_FUNCTION_FIELDS])
  })

  it('guards its own keys and says what the grouping is based on', () => {
    expect(isReportingLineAxis('manager')).toBe(true)
    expect(isReportingLineAxis('team')).toBe(false)
    expect(isJobFunctionField('department')).toBe(true)
    expect(isJobFunctionField('mail')).toBe(false)
    expect(new Set([NOT_IN_DIRECTORY_KEY, GUEST_ACCOUNTS_KEY, NOT_MATCHED_KEY, OUTSIDE_SCOPE_KEY, NO_JOB_FUNCTION_KEY, NOT_TIED_KEY]).size).toBe(6)
    expect(REPORTING_LINE_BASIS).toContain('today')
    expect(ownSpendLabel('Ann')).toBe('Ann (own spend)')
  })

  it('every special row says its own true reason, and none claims a manager is missing', () => {
    expect(NOT_IN_DIRECTORY_LABEL).toContain('directory')
    expect(NOT_IN_DIRECTORY_NOTE).toMatch(/left|never in it/)
    expect(OUTSIDE_SCOPE_LABEL).toContain('outside')
    expect(OUTSIDE_SCOPE_NOTE).toContain('outside')
    expect(NO_JOB_FUNCTION_NOTE).toContain('in today’s directory')
    expect(NO_JOB_FUNCTION_NOTE).not.toMatch(/not in the directory/)
    for (const label of [NOT_IN_DIRECTORY_LABEL, OUTSIDE_SCOPE_LABEL, NO_JOB_FUNCTION_LABEL]) expect(label).not.toMatch(/no manager/i)
  })

  it('guests and not-yet-matched identities are named for what they are, not as missing from the directory', () => {
    expect(GUEST_ACCOUNTS_LABEL).toBe('Guest accounts')
    expect(GUEST_ACCOUNTS_NOTE).toContain('guests')
    expect(NOT_MATCHED_LABEL).toBe('Not yet matched to a directory account')
    expect(NOT_MATCHED_NOTE).toMatch(/billing|enrolment/)
    expect(NOT_MATCHED_LABEL).not.toMatch(/not in today/i)
    expect(GUEST_ACCOUNTS_LABEL).not.toMatch(/not in today/i)
    expect(NOT_IN_DIRECTORY_NOTE).not.toMatch(/guest/i)
  })

  it('the basis is the card subtitle, not a repeat of the heading', () => {
    expect(REPORTING_LINE_BASIS).toBe('today’s reporting lines')
  })
})
