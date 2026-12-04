// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DriversTable from '../../../app/components/reporting/DriversTable.vue'
import type { DriverRow } from '../../../shared/reports/types'

const row = (over: Partial<DriverRow> = {}): DriverRow => ({
  key: 'billable',
  label: 'Billable',
  usd: 15,
  sharePct: 0.5,
  spendClass: 'indicative',
  ...over,
})

const mountTable = (props: Record<string, unknown>) =>
  mount(DriversTable, {
    props: { rows: [row()], headlineUsd: 30, denominatorLabel: 'attributed usage', ...props },
  })

describe('DriversTable on the split axes', () => {
  it('shows the project count under a project-type row', () => {
    const w = mountTable({ rows: [row({ dims: { project_count: '2' } })] })
    expect(w.text()).toContain('2 projects')
  })

  it('says 1 project, not 1 projects', () => {
    const w = mountTable({ rows: [row({ dims: { project_count: '1' } })] })
    expect(w.text()).toContain('1 project')
    expect(w.text()).not.toContain('1 projects')
  })

  it('shows no count on an On no project row', () => {
    const w = mountTable({ rows: [row({ key: '__null_project_type', label: 'On no project' })] })
    expect(w.text()).toContain('On no project')
    expect(w.text()).not.toMatch(/\d+ projects?/)
  })

  it('prints the axis note when an admin has no kinds of work yet', () => {
    const w = mountTable({
      rows: [row({ key: '__null_activity', label: 'Not set' })],
      axisNote: 'An admin defines the list under Admin, Activity tags.',
    })
    expect(w.text()).toContain('Activity tags')
  })

  it('adds the WBS code and project type columns only when asked', () => {
    const dims = { wbs_code: 'W-100', project_type: 'billable' }
    const off = mountTable({ rows: [row({ dims })] })
    expect(off.text()).not.toContain('W-100')
    const on = mountTable({ rows: [row({ dims })], projectColumns: true })
    expect(on.text()).toContain('W-100')
    expect(on.text().toLowerCase()).toContain('wbs')
  })
})
