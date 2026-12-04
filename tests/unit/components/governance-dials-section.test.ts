// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import GovernanceDialsSection from '../../../app/components/admin/GovernanceDialsSection.vue'
import type { GovernanceDialsData } from '../../../app/components/admin/GovernanceDialsSection.vue'

const REGION_APAC = '11111111-1111-1111-1111-111111111111'
const REGION_EMEA = '22222222-2222-2222-2222-222222222222'

function fixture(): GovernanceDialsData {
  const at = '2026-06-10 00:00:00+00'
  return {
    platform_only_keys: [
      'reconciliation.gap_threshold',
      'reconciliation.epsilon_usd',
      'reconciliation.lag_buffer_hours',
    ],
    keys: [
      'velocity.spike_threshold',
      'reconciliation.gap_threshold',
      'reconciliation.epsilon_usd',
      'reconciliation.lag_buffer_hours',
    ],
    platform: [
      { key: 'velocity.spike_threshold', value: 0.25, updated_at: at },
      { key: 'reconciliation.gap_threshold', value: 0.05, updated_at: at },
      { key: 'reconciliation.epsilon_usd', value: 1, updated_at: at },
      { key: 'reconciliation.lag_buffer_hours', value: 24, updated_at: at },
    ],
    region_overrides: [
      {
        key: 'velocity.spike_threshold',
        region_id: REGION_APAC,
        region_code: 'APAC',
        value: 0.5,
        updated_at: at,
      },
      {
        key: 'reconciliation.epsilon_usd',
        region_id: REGION_EMEA,
        region_code: 'EMEA',
        value: 2,
        updated_at: at,
      },
    ],
  }
}

const REGIONS = [
  { id: REGION_APAC, code: 'APAC', display_name: 'Asia Pacific' },
  { id: REGION_EMEA, code: 'EMEA', display_name: 'Europe, Middle East & Africa' },
]

function mountRegionAdmin(data: GovernanceDialsData = fixture()) {
  return mount(GovernanceDialsSection, {
    props: { data, regions: [], orgWide: false, regionId: REGION_APAC, regionCode: 'APAC' },
  })
}

function mountOrgWide(data: GovernanceDialsData = fixture()) {
  return mount(GovernanceDialsSection, {
    props: { data, regions: REGIONS, orgWide: true, regionId: null, regionCode: null },
  })
}

beforeEach(() => {
  vi.unstubAllGlobals()
})

const KEY = 'velocity.spike_threshold'
const q = (w: ReturnType<typeof mountOrgWide>, id: string) => w.find(`[data-testid="${id}"]`)

describe('AdminGovernanceDialsSection', () => {
  it('a switch setting’s checkbox is named by the policy, not by On/Off', () => {
    const base = fixture()
    const key = 'projects.pm_own_region_only'
    const w = mountOrgWide({
      ...base,
      keys: [...base.keys, key],
      platform: [...base.platform, { key, value: 0, updated_at: '2026-06-10 00:00:00+00' }],
      switch_keys: [key],
      platform_only_keys: [key],
    })
    const box = w.find(`[data-testid="governance-input-${key}"]`)
    expect(box.attributes('type')).toBe('checkbox')
    expect(box.attributes('id')).toBe(`governance-input-${key}`)
    expect(w.find(`label[for="governance-input-${key}"]`).text()).toBe('Project Managers create only in their own region')
    expect(w.text()).toContain('Off')
  })

  it('shows plain words and percentages, never a typed ratio, "Effective" or "Platform"', () => {
    const w = mountRegionAdmin()
    expect(w.text()).toContain('Spending fast')
    expect(w.text()).toContain('Usage not recorded')
    expect(w.text()).toContain('Wait before comparing')
    expect(q(w, `governance-effective-${KEY}`).text()).toBe('50%')
    expect((q(w, `governance-input-${KEY}`).element as HTMLInputElement).value).toBe('50')
    expect(q(w, 'governance-effective-reconciliation.lag_buffer_hours').text()).toBe('24 hours')
    expect(q(w, 'governance-effective-reconciliation.gap_threshold').text()).toBe('5%')
    expect(w.text()).not.toMatch(/0\.25|0\.5\b|Effective|Platform|cannot be removed/)
  })

  it('names where each value comes from: the company default or the region', () => {
    const region = mountRegionAdmin()
    expect(q(region, `governance-source-${KEY}`).text()).toBe('APAC')
    expect(q(region, `governance-company-${KEY}`).text()).toBe('Company default: 25%')
    expect(q(region, 'governance-source-reconciliation.epsilon_usd').text()).toBe('company default')
    const org = mountOrgWide()
    expect(q(org, `governance-source-${KEY}`).text()).toBe('company default')
    expect(q(org, `governance-company-${KEY}`).exists()).toBe(false)
  })

  it('org-wide: choosing a region shows that region’s value and its name as the source', async () => {
    const w = mountOrgWide()
    await q(w, 'settings-governance-scope').setValue(REGION_APAC)
    expect(q(w, `governance-effective-${KEY}`).text()).toBe('50%')
    expect(q(w, `governance-source-${KEY}`).text()).toBe('Asia Pacific')
  })

  it('a region admin gets no scope picker', () => {
    expect(q(mountRegionAdmin(), 'settings-governance-scope').exists()).toBe(false)
  })

  it('one Save for the page: nothing is sent until it is pressed, and the changes are listed first', async () => {
    const put = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', put)
    const w = mountRegionAdmin()
    expect(q(w, 'governance-save').attributes('disabled')).toBeDefined()
    await q(w, `governance-input-${KEY}`).setValue('30')
    expect(put).not.toHaveBeenCalled()
    expect(q(w, 'governance-changes').text()).toContain('Spending fast, APAC: from 50% to 30%')
    expect(w.emitted('update:dirty')?.at(-1)).toEqual([true])
    await q(w, 'governance-save').trigger('click')
    await flushPromises()
    expect(put).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledWith('/api/v1/admin/governance-settings', {
      method: 'PUT',
      body: { key: KEY, scope_type: 'region', region_id: REGION_APAC, value: 0.3 },
    })
    expect(w.emitted('saved')).toHaveLength(1)
    expect(q(w, 'settings-governance-toast-ok').exists()).toBe(true)
    expect(w.emitted('update:dirty')?.at(-1)).toEqual([false])
  })

  it('several edits go out together from the one Save, platform scope without a region id', async () => {
    const put = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', put)
    const w = mountOrgWide()
    await q(w, 'governance-input-reconciliation.lag_buffer_hours').setValue('48')
    await q(w, 'governance-input-reconciliation.gap_threshold').setValue('7')
    expect(q(w, 'governance-changes').text()).toContain('2 changes to save')
    await q(w, 'governance-save').trigger('click')
    await flushPromises()
    expect(put).toHaveBeenCalledWith('/api/v1/admin/governance-settings', {
      method: 'PUT',
      body: { key: 'reconciliation.lag_buffer_hours', scope_type: 'platform', value: 48 },
    })
    expect(put).toHaveBeenCalledWith('/api/v1/admin/governance-settings', {
      method: 'PUT',
      body: { key: 'reconciliation.gap_threshold', scope_type: 'platform', value: 0.07 },
    })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('"Use the company default" removes a region value on Save, and can be undone before it', async () => {
    const del = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', del)
    const w = mountRegionAdmin()
    await q(w, `governance-use-default-${KEY}`).trigger('click')
    expect(q(w, 'governance-changes').text()).toContain('Spending fast, APAC: from 50% back to the company default (25%)')
    await q(w, `governance-keep-region-${KEY}`).trigger('click')
    expect(q(w, 'governance-changes').exists()).toBe(false)
    await q(w, `governance-use-default-${KEY}`).trigger('click')
    await q(w, 'governance-save').trigger('click')
    await flushPromises()
    expect(del).toHaveBeenCalledWith('/api/v1/admin/governance-settings', {
      method: 'DELETE',
      query: { key: KEY, region_id: REGION_APAC },
    })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('offers no "use the company default" where there is no region value', () => {
    const w = mountOrgWide()
    expect(q(w, `governance-use-default-${KEY}`).exists()).toBe(false)
  })

  it('refuses a value the server would refuse, with a plain reason, and keeps Save off', async () => {
    const put = vi.fn()
    vi.stubGlobal('$fetch', put)
    const w = mountRegionAdmin()
    await q(w, `governance-input-${KEY}`).setValue('2000')
    expect(q(w, `governance-problem-${KEY}`).text()).toBe('Use more than 0% and at most 1000%.')
    expect(q(w, 'governance-save').attributes('disabled')).toBeDefined()
    await q(w, `governance-input-${KEY}`).setValue('')
    expect(q(w, `governance-problem-${KEY}`).text()).toBe('Enter a number.')
    expect(put).not.toHaveBeenCalled()
  })

  it('whole-number settings refuse a fraction', async () => {
    const w = mountOrgWide()
    await q(w, 'governance-input-reconciliation.lag_buffer_hours').setValue('1.5')
    expect(q(w, 'governance-problem-reconciliation.lag_buffer_hours').text()).toBe('Use a whole number.')
  })

  it('typing the value already in force is not a change', async () => {
    const w = mountRegionAdmin()
    await q(w, `governance-input-${KEY}`).setValue('30')
    await q(w, `governance-input-${KEY}`).setValue('50')
    expect(q(w, 'governance-changes').exists()).toBe(false)
    expect(q(w, 'governance-save').attributes('disabled')).toBeDefined()
  })

  it('discarding puts every row back', async () => {
    const w = mountRegionAdmin()
    await q(w, `governance-input-${KEY}`).setValue('30')
    await q(w, 'governance-discard').trigger('click')
    expect((q(w, `governance-input-${KEY}`).element as HTMLInputElement).value).toBe('50')
    expect(w.emitted('update:dirty')?.at(-1)).toEqual([false])
  })

  it('a refused save shows the server’s plain reason and keeps the edit, without a saved emit', async () => {
    const put = vi.fn().mockRejectedValue({
      data: { data: { detail: "Value 99 for 'velocity.spike_threshold' is outside (0, 10]." } },
    })
    vi.stubGlobal('$fetch', put)
    const w = mountRegionAdmin()
    await q(w, `governance-input-${KEY}`).setValue('900')
    await q(w, 'governance-save').trigger('click')
    await flushPromises()
    const toast = q(w, 'settings-governance-toast-err')
    expect(toast.exists()).toBe(true)
    expect(toast.text()).toContain('is outside (0, 10]')
    expect(w.emitted('saved')).toBeUndefined()
    expect((q(w, `governance-input-${KEY}`).element as HTMLInputElement).value).toBe('900')
  })

  it('company-wide settings offer no region value: locked in a region, an old region row is ignored', async () => {
    const wrapper = mountRegionAdmin()
    for (const key of ['reconciliation.gap_threshold', 'reconciliation.epsilon_usd', 'reconciliation.lag_buffer_hours']) {
      expect(wrapper.find(`[data-testid="governance-locked-${key}"]`).exists()).toBe(true)
      expect(wrapper.find(`[data-testid="governance-input-${key}"]`).exists()).toBe(false)
    }
    expect(wrapper.find(`[data-testid="governance-locked-${KEY}"]`).exists()).toBe(false)
    expect(wrapper.find(`[data-testid="governance-input-${KEY}"]`).exists()).toBe(true)

    const orgWide = mountOrgWide()
    await orgWide.find('[data-testid="settings-governance-scope"]').setValue(REGION_EMEA)
    expect(orgWide.find('[data-testid="governance-source-reconciliation.epsilon_usd"]').text()).toBe('company default')
    expect(orgWide.find('[data-testid="governance-effective-reconciliation.epsilon_usd"]').text()).toBe('$1')
  })
})
