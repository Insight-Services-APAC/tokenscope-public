// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ProviderOrgDialog from '../../../app/components/admin/ProviderOrgDialog.vue'
import ProviderEnterpriseDialog from '../../../app/components/admin/ProviderEnterpriseDialog.vue'
import OpenaiVerifyDialog from '../../../app/components/admin/OpenaiVerifyDialog.vue'

const ENTERPRISES = [
  { id: 'e-gh', provider: 'github', externalId: 'acme-corp', displayName: 'Acme (GitHub)' },
  { id: 'e-an', provider: 'anthropic', externalId: 'org-x', displayName: 'Acme (Anthropic)' },
]
const REGIONS = [
  { id: 'r-apac', code: 'apac', displayName: 'APAC' },
  { id: 'r-amer', code: 'amer', displayName: 'Americas' },
]

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('ProviderOrgDialog — anthropic discover flow', () => {
  it('gates Discover on a valid credential name, then auto-fills org id + variant on 200', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      organizationId: 'org-discovered-123',
      apiKindDetected: 'enterprise-analytics',
      keyFormatLooksLike: 'analytics',
    })
    vi.stubGlobal('$fetch', fetchMock)

    const wrapper = mount(ProviderOrgDialog, {
      props: { open: true, target: null, enterprises: ENTERPRISES, regions: REGIONS, canDiscoverOrg: true, canCreateAnthropicOrg: true },
    })
    await flushPromises()

    const discoverBtn = wrapper.find('[data-testid="po-discover"]')
    expect(discoverBtn.exists()).toBe(true)
    expect(discoverBtn.attributes('disabled')).toBeDefined()

    await wrapper.find('[data-testid="po-cred"]').setValue('acme-admin-key')
    expect(wrapper.find('[data-testid="po-discover"]').attributes('disabled')).toBeUndefined()

    await wrapper.find('[data-testid="po-discover"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/admin/reconciliation/anthropic/discover',
      expect.objectContaining({ method: 'POST', body: { credentialSecretName: 'acme-admin-key' } }),
    )
    const orgId = wrapper.find('[data-testid="po-org-id"]')
    expect((orgId.element as HTMLInputElement).value).toBe('org-discovered-123')
    expect(orgId.attributes('readonly')).toBeDefined()
    expect(wrapper.find('[data-testid="po-discover-note"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="po-discover-note"]').text()).toContain('Enterprise Analytics')
  })

  it('surfaces the SAFE 422 reason inline (no raw error leak)', async () => {
    const fetchMock = vi.fn().mockRejectedValue({ data: { reason: '403-forbidden-scope' } })
    vi.stubGlobal('$fetch', fetchMock)

    const wrapper = mount(ProviderOrgDialog, {
      props: { open: true, target: null, enterprises: ENTERPRISES, regions: REGIONS, canDiscoverOrg: true, canCreateAnthropicOrg: true },
    })
    await flushPromises()
    await wrapper.find('[data-testid="po-cred"]').setValue('acme-admin-key')
    await wrapper.find('[data-testid="po-discover"]').trigger('click')
    await flushPromises()

    const err = wrapper.find('[data-testid="po-discover-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text().toLowerCase()).toContain('forbidden')
    expect((wrapper.find('[data-testid="po-org-id"]').element as HTMLInputElement).value).toBe('')
  })

  it('a region admin is not offered the Anthropic create path, which could only end in 403', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('$fetch', fetchMock)

    const wrapper = mount(ProviderOrgDialog, {
      props: { open: true, target: null, enterprises: ENTERPRISES, regions: REGIONS, canDiscoverOrg: false, canCreateAnthropicOrg: false },
    })
    await flushPromises()

    const select = wrapper.find('[data-testid="po-provider"]')
    expect((select.element as HTMLSelectElement).value).toBe('github')
    expect(select.findAll('option').map((o) => o.attributes('value'))).toEqual(['github'])
    expect(wrapper.find('[data-testid="po-anthropic-platform-only"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="po-cred"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="po-discover"]').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('ProviderOrgDialog — github path', () => {
  it('shows the github-only enterprise picker and POSTs api_kind=null', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: 'new-org' })
    vi.stubGlobal('$fetch', fetchMock)

    const wrapper = mount(ProviderOrgDialog, {
      props: { open: true, target: null, enterprises: ENTERPRISES, regions: REGIONS },
    })
    await flushPromises()

    await wrapper.find('[data-testid="po-provider"]').setValue('github')
    await flushPromises()

    expect(wrapper.find('[data-testid="po-discover"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="po-org-id-gh"]').exists()).toBe(true)
    const picker = wrapper.find('[data-testid="po-enterprise"]')
    expect(picker.exists()).toBe(true)
    const options = picker.findAll('option')
    expect(options.map((o) => o.text()).join(' ')).toContain('Acme (GitHub)')
    expect(options.map((o) => o.text()).join(' ')).not.toContain('Acme (Anthropic)')

    const regionPicker = wrapper.find('[data-testid="po-region"]')
    expect(regionPicker.exists()).toBe(true)
    expect(regionPicker.findAll('option').map((o) => o.text()).join(' ')).toContain('APAC')

    await wrapper.find('[data-testid="po-org-id-gh"]').setValue('acme-engineering')
    await wrapper.find('[data-testid="po-display-name"]').setValue('Acme Engineering')
    await picker.setValue('e-gh')
    await regionPicker.setValue('r-apac')
    await wrapper.find('[data-testid="po-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/admin/reconciliation/orgs',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({
          provider: 'github',
          externalOrgId: 'acme-engineering',
          apiKind: null,
          credentialSecretName: null,
          providerEnterpriseId: 'e-gh',
          regionId: 'r-apac',
        }),
      }),
    )
    expect(wrapper.emitted('saved')).toBeTruthy()
  })
})

describe('ProviderEnterpriseDialog — Copilot billing (ADR-0010 D1/D2)', () => {
  it('shows the Copilot billing fields for github and sends flat + allowance', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: 'new-ent' })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(ProviderEnterpriseDialog, { props: { open: true, target: null } })
    await flushPromises()

    expect(wrapper.find('[data-testid="pe-copilot-billing"]').exists()).toBe(true)
    await wrapper.find('[data-testid="pe-external-id"]').setValue('acme-corp')
    await wrapper.find('[data-testid="pe-display-name"]').setValue('Acme')
    await wrapper.find('[data-testid="pe-flat"]').setValue('39')
    await wrapper.find('[data-testid="pe-allowance"]').setValue('70')
    await wrapper.find('[data-testid="pe-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/admin/reconciliation/enterprises',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({ flatSeatPriceUsd: 39, includedAllowanceUsd: 70 }),
      }),
    )
  })

  it('hides the Copilot billing fields for anthropic (pure metered — no flat/allowance)', async () => {
    vi.stubGlobal('$fetch', vi.fn())
    const wrapper = mount(ProviderEnterpriseDialog, { props: { open: true, target: null } })
    await flushPromises()
    expect(wrapper.find('[data-testid="pe-copilot-billing"]').exists()).toBe(true)
    await wrapper.find('[data-testid="pe-provider"]').setValue('anthropic')
    await flushPromises()
    expect(wrapper.find('[data-testid="pe-copilot-billing"]').exists()).toBe(false)
  })
})

describe('ProviderOrgDialog — github slug lowercase guard (mig 0064)', () => {
  it('warns + disables submit on a mixed-case github org slug', async () => {
    vi.stubGlobal('$fetch', vi.fn())
    const wrapper = mount(ProviderOrgDialog, {
      props: { open: true, target: null, enterprises: ENTERPRISES, regions: REGIONS },
    })
    await flushPromises()
    await wrapper.find('[data-testid="po-provider"]').setValue('github')
    await flushPromises()
    await wrapper.find('[data-testid="po-org-id-gh"]').setValue('Acme-Engineering')
    await wrapper.find('[data-testid="po-display-name"]').setValue('Acme Engineering')
    await flushPromises()

    expect(wrapper.find('[data-testid="po-slug-warn"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="po-submit"]').attributes('disabled')).toBeDefined()
  })
})

describe('ProviderEnterpriseDialog', () => {
  it('rejects a mixed-case github slug client-side (submit stays disabled)', async () => {
    vi.stubGlobal('$fetch', vi.fn())
    const wrapper = mount(ProviderEnterpriseDialog, {
      props: { open: true, target: null },
    })
    await flushPromises()
    await wrapper.find('[data-testid="pe-external-id"]').setValue('Acme-Corp')
    await wrapper.find('[data-testid="pe-display-name"]').setValue('Acme')
    await flushPromises()

    expect(wrapper.find('[data-testid="pe-slug-warn"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="pe-submit"]').attributes('disabled')).toBeDefined()
  })

  it('surfaces a served 409 inline and does not emit saved', async () => {
    const fetchMock = vi.fn().mockRejectedValue({
      data: { data: { detail: "A github enterprise with external_id 'acme-corp' already exists." } },
    })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(ProviderEnterpriseDialog, {
      props: { open: true, target: null },
    })
    await flushPromises()
    await wrapper.find('[data-testid="pe-external-id"]').setValue('acme-corp')
    await wrapper.find('[data-testid="pe-display-name"]').setValue('Acme')
    await wrapper.find('[data-testid="pe-submit"]').trigger('click')
    await flushPromises()

    const err = wrapper.find('[data-testid="provider-enterprise-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain('already exists')
    expect(wrapper.emitted('saved')).toBeFalsy()
  })
})

describe('ProviderEnterpriseDialog — OpenAI coverage setup', () => {
  const existing = {
    id: 'workspace-row',
    provider: 'openai' as const,
    externalId: '9a1e0000-0000-4000-8000-000000000001',
    displayName: 'Example workspace',
    reconciliationMode: 'indicative',
    billing: 'tracked',
    credentialSecretName: null,
    flatSeatPriceUsd: null,
    includedAllowanceUsd: null,
    overageAllocationPolicy: 'consumption-share',
    githubAppId: null,
    openaiBillingPlan: 'enterprise-credits' as const,
  }

  it('offers only supported billing modes and saves an unconfirmed workspace without a key', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: existing.id })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(ProviderEnterpriseDialog, { props: { open: true, target: null } })
    await flushPromises()

    await wrapper.get('[data-testid="pe-provider"]').setValue('openai')
    const plan = wrapper.get<HTMLSelectElement>('[data-testid="pe-openai-plan"]')
    expect(plan.element.value).toBe('unconfirmed')
    expect(plan.findAll('option').filter((option) => !Object.hasOwn(option.attributes(), 'disabled')).map((option) => option.attributes('value'))).toEqual([
      'unconfirmed', 'enterprise-usd', 'enterprise-credits',
    ])
    expect(plan.get('option[value="business"]').attributes()).toHaveProperty('disabled')
    expect(wrapper.find('[data-testid="pe-billing"]').exists()).toBe(false)
    await wrapper.get('[data-testid="pe-external-id"]').setValue(existing.externalId)
    await wrapper.get('[data-testid="pe-display-name"]').setValue(existing.displayName)
    await wrapper.get('[data-testid="pe-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/reconciliation/enterprises', {
      method: 'POST',
      body: expect.objectContaining({
        provider: 'openai',
        reconciliationMode: 'indicative',
        openaiBillingPlan: 'unconfirmed',
        credentialSecretName: null,
      }),
    })
    expect(wrapper.emitted('saved')).toBeTruthy()
  })

  it('edits the saved plan without changing the provider or requiring a credential', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: existing.id })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(ProviderEnterpriseDialog, { props: { open: true, target: existing } })
    await flushPromises()

    const plan = wrapper.get<HTMLSelectElement>('[data-testid="pe-openai-plan"]')
    expect(plan.element.value).toBe('enterprise-credits')
    await plan.setValue('enterprise-usd')
    await wrapper.get('[data-testid="pe-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/reconciliation/enterprises/workspace-row', {
      method: 'PATCH',
      body: expect.objectContaining({ openaiBillingPlan: 'enterprise-usd', credentialSecretName: null }),
    })
    const [, args] = fetchMock.mock.calls[0]!
    expect(args.body).not.toHaveProperty('provider')
  })

  const openCharging = async (over: Record<string, unknown>) => {
    const fetchMock = vi.fn().mockResolvedValue({ id: existing.id })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(ProviderEnterpriseDialog, {
      props: { open: true, target: { ...existing, ...over }, chargingMonthStart: '2027-01-01' },
    })
    await flushPromises()
    const charge = () => wrapper.get<HTMLInputElement>('[data-testid="pe-openai-charge"]')
    const note = () => wrapper.get('[data-testid="pe-openai-charge-note"]').text()
    const save = async () => {
      await wrapper.get('[data-testid="pe-submit"]').trigger('click')
      await flushPromises()
      return fetchMock.mock.calls[0]?.[1].body as Record<string, unknown>
    }
    return { wrapper, charge, note, save }
  }

  it('charging is off by default, and turning it on names the month the server gave', async () => {
    const { charge, note, save } = await openCharging({ openaiBillingPlan: 'enterprise-usd' })
    expect(charge().element.checked).toBe(false)
    expect(note()).toBe("Charges from 1 January 2027. Earlier months don't change. Only for the Enterprise dollar plan.")
    await charge().setValue(true)
    expect(await save()).toMatchObject({ billing: 'billed', chargingMonthStart: '2027-01-01' })
  })

  it('sends no month when the switch stays as it was', async () => {
    const { save } = await openCharging({ openaiBillingPlan: 'enterprise-usd', billing: 'billed', openaiChargedFrom: '2026-10-01' })
    expect(await save()).not.toHaveProperty('chargingMonthStart')
  })

  it('when the month has moved, shows the new one and saves it on the second try', async () => {
    const { wrapper, charge, note, save } = await openCharging({ openaiBillingPlan: 'enterprise-usd' })
    const fetchMock = vi.fn()
      .mockRejectedValueOnce({ statusCode: 409, data: { data: { detail: 'moved', chargingMonthStart: '2027-02-01' } } })
      .mockResolvedValue({ id: existing.id })
    vi.stubGlobal('$fetch', fetchMock)
    await charge().setValue(true)
    await save()
    expect(wrapper.emitted('saved')).toBeUndefined()
    expect(note()).toContain('Charges from 1 February 2027.')
    expect(wrapper.get('[data-testid="provider-enterprise-error"]').text()).toBe(
      "A new month has started, so nothing was saved. OpenAI's bill would now be charged from 1 February 2027. Save again to confirm.",
    )
    await save()
    expect(fetchMock.mock.calls[1]![1].body).toMatchObject({ billing: 'billed', chargingMonthStart: '2027-02-01' })
    expect(wrapper.emitted('saved')).toHaveLength(1)
  })

  it.each(['enterprise-credits', 'unconfirmed'])('the switch cannot be used on the %s plan', async (plan) => {
    const { charge, save } = await openCharging({ openaiBillingPlan: plan })
    expect(charge().element.disabled).toBe(true)
    expect((await save()).billing).toBe('tracked')
  })

  it('a charged workspace says since when, and turning it off keeps the earlier months', async () => {
    const { charge, note, save } = await openCharging({ openaiBillingPlan: 'enterprise-usd', billing: 'billed', openaiChargedFrom: '2026-10-01' })
    expect(charge().element.checked).toBe(true)
    expect(note()).toContain('Charged from 1 October 2026.')
    await charge().setValue(false)
    expect(note()).toContain('Stops charging from 1 January 2027. Earlier months keep what they were charged.')
    expect((await save()).billing).toBe('tracked')
  })

  it('changing a charged workspace to another plan turns charging off in the same save', async () => {
    const { wrapper, note, save } = await openCharging({ openaiBillingPlan: 'enterprise-usd', billing: 'billed', openaiChargedFrom: '2026-10-01' })
    await wrapper.get('[data-testid="pe-openai-plan"]').setValue('enterprise-credits')
    expect(note()).toContain('Stops charging from the day you save this plan. Earlier days keep what they were charged.')
    const body = await save()
    expect(body).not.toHaveProperty('chargingMonthStart')
    expect(body.billing).toBe('tracked')
    expect(body.openaiBillingPlan).toBe('enterprise-credits')
  })

  it('a new workspace has no switch and sends no billing', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: existing.id })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(ProviderEnterpriseDialog, { props: { open: true, target: null } })
    await flushPromises()
    await wrapper.get('[data-testid="pe-provider"]').setValue('openai')
    expect(wrapper.find('[data-testid="pe-openai-charging"]').exists()).toBe(false)
  })
})

describe('OpenAI connection verification', () => {
  const target = { id: '9a1e0000-0000-4000-8000-000000000001', displayName: 'Example workspace' }

  it('shows usage and member access independently and sends only the saved row ID', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ usage: 'verified', members: 'denied' })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(OpenaiVerifyDialog, { props: { target } })
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/reconciliation/openai/verify', {
      method: 'POST',
      body: { enterpriseId: target.id },
    })
    expect(wrapper.get('[data-testid="openai-verify-usage"]').text()).toBe('Verified')
    expect(wrapper.get('[data-testid="openai-verify-members"]').text()).toBe('Access denied')
    expect(wrapper.text()).toContain('Usage coverage comes from the workspace')
  })

  it('shows a safe failure and can recheck a workspace without a configured key', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('internal diagnostics fixture'))
      .mockResolvedValueOnce({ usage: 'pending', members: 'pending' })
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(OpenaiVerifyDialog, { props: { target } })
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Could not verify the OpenAI connection.')
    expect(wrapper.text()).not.toContain('internal diagnostics fixture')
    await wrapper.get('[data-testid="openai-verify-retry"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="openai-verify-usage"]').text()).toBe('Key pending')
    expect(wrapper.get('[data-testid="openai-verify-members"]').text()).toBe('Key pending')
  })
})
