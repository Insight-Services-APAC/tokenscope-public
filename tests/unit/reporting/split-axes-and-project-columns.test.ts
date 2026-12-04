// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  SPLIT_AXES,
  isSplitAxis,
  NO_ACTIVITY_TAGS_NOTE,
  projectCountNote,
  splitAxisGapReason,
} from '../../../shared/reports/split-axes'
import { splitAxisChargebackCoverage } from '../../../server/reporting/engine/split-axis'
import { DRIVER_PROJECT_CSV_COLUMNS, driverProjectCsvCells } from '../../../server/reporting/params'
import { tokenSheetToCsv, type TokenSheetRow } from '../../../server/reporting/teammate'
import {
  DEFAULT_DRIVERS_AXIS,
  REGION_REPORT_AXES,
  resolveBuSplit,
  resolveDriversAxis,
} from '../../../app/components/reporting/driver-axes'

describe('split axes', () => {
  it('names exactly the two new axes', () => {
    expect([...SPLIT_AXES]).toEqual(['project-type', 'activity'])
    expect(isSplitAxis('activity')).toBe(true)
    expect(isSplitAxis('project')).toBe(false)
  })

  it('counts projects in the plural and the singular', () => {
    expect(projectCountNote(1)).toBe('1 project')
    expect(projectCountNote(3)).toBe('3 projects')
    expect(projectCountNote(1200)).toBe('1,200 projects')
  })

  it('tells an admin where the list of kinds of work lives', () => {
    expect(NO_ACTIVITY_TAGS_NOTE).toContain('Admin, Activity tags')
  })

  it('says on the chargeback lens that the rows are attributed usage, not the bill', () => {
    for (const axis of SPLIT_AXES) {
      const c = splitAxisChargebackCoverage(axis)
      expect(c.providers).toEqual([])
      expect(c.gaps).toEqual([{ provider: null, reason: splitAxisGapReason(axis) }])
      expect(c.gaps[0]!.reason).toContain('attributed usage')
    }
  })
})

describe('driver axis resolution from the URL', () => {
  it('offers the split axes on the region and across reports', () => {
    for (const axis of SPLIT_AXES) expect(REGION_REPORT_AXES).toContain(axis)
  })

  it('falls back to the default for an axis the report does not offer', () => {
    expect(resolveDriversAxis(null)).toBe(DEFAULT_DRIVERS_AXIS)
    expect(resolveDriversAxis('nonsense')).toBe(DEFAULT_DRIVERS_AXIS)
    expect(resolveDriversAxis('practice', { inPractice: true })).toBe(DEFAULT_DRIVERS_AXIS)
    expect(resolveDriversAxis('practice')).toBe('practice')
    expect(resolveDriversAxis('activity', { inPractice: true })).toBe('activity')
  })

  it('resolves the Business Unit split, defaulting to project type', () => {
    expect(resolveBuSplit('activity')).toBe('activity')
    expect(resolveBuSplit('project')).toBe('project-type')
    expect(resolveBuSplit(undefined)).toBe('project-type')
  })
})

describe('project columns on the report CSVs', () => {
  it('appends wbs_code and project_type, blank on a non-project axis', () => {
    expect(DRIVER_PROJECT_CSV_COLUMNS).toBe('wbs_code,project_type')
    expect(driverProjectCsvCells({})).toBe(',')
    expect(driverProjectCsvCells({ dims: { wbs_code: 'W-1', project_type: 'billable' } })).toBe('W-1,billable')
    expect(driverProjectCsvCells({ dims: { wbs_code: null, project_type: 'internal' } })).toBe(',internal')
  })

  it('neutralises a spreadsheet formula in a wbs code', () => {
    expect(driverProjectCsvCells({ dims: { wbs_code: '=1+1', project_type: 'billable' } })).not.toMatch(/^=/)
  })

  it('ends the per-person token sheet header with the two columns', () => {
    const row: TokenSheetRow = {
      projectId: '9a1e0000-0000-4000-8000-000000000001',
      projectCode: 'P1',
      projectName: 'Alpha',
      wbsCode: 'W-9',
      projectType: 'pursuit',
      contributionUsd: 1,
      projectWindowUsd: 2,
      allocationUsd: null,
      sharePct: 0.5,
    }
    const csv = tokenSheetToCsv(
      {
        id: '9a1e0000-0000-4000-8000-000000000002',
        displayName: 'A Person',
        email: 'a@n.test',
        isActive: true,
        isProvisional: false,
        practice: null,
      } as never,
      { token: 't', label: 'Scope', usage: {} as never, key: 'k' },
      { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' },
      [row, { ...row, wbsCode: null }],
    )
    const lines = csv.split('\n')
    expect(lines[3]).toBe(
      'project_code,project,their_contribution_usd,project_window_usd,share_of_project,allocation_usd,wbs_code,project_type',
    )
    expect(lines[4]).toMatch(/,W-9,pursuit$/)
    expect(lines[5]).toMatch(/,,pursuit$/)
  })
})
