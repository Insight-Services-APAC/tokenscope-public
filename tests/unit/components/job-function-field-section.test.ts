// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { useReportingLineStamp } from '../../../app/composables/useReportingLineStamp'
import Section from '../../../app/components/admin/JobFunctionFieldSection.vue'
import { JOB_FUNCTION_FIELDS } from '../../../shared/reports/reporting-line'
import { ADMIN_NAV } from '../../../shared/nav/admin-nav'

beforeEach(() => {
  useReportingLineStamp().value = null
})
afterEach(() => vi.unstubAllGlobals())

describe('job function setting, now in admin settings', () => {
  it('offers every allowed directory field and starts on the saved one', () => {
    const w = mount(Section, { props: { field: 'department' } })
    const select = w.find('[data-testid="job-function-field-select"]')
    expect(select.findAll('option').map((o) => o.attributes('value'))).toEqual([...JOB_FUNCTION_FIELDS])
    expect((select.element as HTMLSelectElement).value).toBe('department')
  })

  it('Save sends the chosen field to the setting route and says so', async () => {
    const put = vi.fn(async () => ({ builtAt: '2026-07-02T09:00:00Z' }))
    vi.stubGlobal('$fetch', put)
    const w = mount(Section, { props: { field: 'job_title' } })
    await w.find('[data-testid="job-function-field-select"]').setValue('division')
    await w.find('[data-testid="job-function-field-save"]').trigger('click')
    await flushPromises()
    expect(put).toHaveBeenCalledWith('/api/v1/admin/reporting-lines/setting', { method: 'PUT', body: { jobFunctionField: 'division' } })
    expect(w.find('[data-testid="job-function-field-saved"]').exists()).toBe(true)
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('a save stamps the shared report key with the rebuild time', async () => {
    vi.stubGlobal('$fetch', vi.fn(async () => ({ builtAt: '2026-07-02T09:00:00Z' })))
    const w = mount(Section, { props: { field: 'job_title' } })
    await w.find('[data-testid="job-function-field-save"]').trigger('click')
    await flushPromises()
    expect(useReportingLineStamp().value).toBe('2026-07-02T09:00:00Z')
  })

  it('changing the choice after a save clears "Reports now group by this field"', async () => {
    vi.stubGlobal('$fetch', vi.fn(async () => ({ builtAt: '2026-07-02T09:00:00Z' })))
    const w = mount(Section, { props: { field: 'job_title' } })
    await w.find('[data-testid="job-function-field-save"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="job-function-field-saved"]').exists()).toBe(true)
    await w.find('[data-testid="job-function-field-select"]').setValue('department')
    expect(w.find('[data-testid="job-function-field-saved"]').exists()).toBe(false)
  })

  it('the field cannot change while a save is in flight, so the saved message names what was saved', async () => {
    let release: (v: unknown) => void = () => {}
    vi.stubGlobal('$fetch', vi.fn(() => new Promise((r) => { release = r })))
    const w = mount(Section, { props: { field: 'job_title' } })
    await w.find('[data-testid="job-function-field-select"]').setValue('department')
    await w.find('[data-testid="job-function-field-save"]').trigger('click')
    expect(w.find('[data-testid="job-function-field-select"]').attributes('disabled')).toBeDefined()
    release({ builtAt: '2026-07-02T09:00:00Z' })
    await flushPromises()
    expect(w.find('[data-testid="job-function-field-select"]').attributes('disabled')).toBeUndefined()
    expect((w.find('[data-testid="job-function-field-select"]').element as HTMLSelectElement).value).toBe('department')
  })

  it('a refused save shows the error and does not claim success', async () => {
    vi.stubGlobal('$fetch', vi.fn(async () => {
      throw { data: { statusMessage: 'Forbidden' } }
    }))
    const w = mount(Section, { props: { field: 'job_title' } })
    await w.find('[data-testid="job-function-field-save"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="job-function-field-error"]').exists()).toBe(true)
    expect(w.find('[data-testid="job-function-field-saved"]').exists()).toBe(false)
    expect(w.emitted('saved')).toBeUndefined()
  })

  it('lives on the Directory admin page, a Placement tab under Organisation', () => {
    const placement = ADMIN_NAV.find((g) => g.label === 'Organisation')!.entries.find((e) => e.testid === 'placement')!
    const dir = placement.items.find((i) => i.to === '/admin/policies/directory-exclusions')!
    expect(dir.label).toBe('Directory')
    expect(dir.access).toBe('admin')
  })
})
