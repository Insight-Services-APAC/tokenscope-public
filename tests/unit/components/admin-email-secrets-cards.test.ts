// @vitest-environment happy-dom
import { stubServerClock } from '../../helpers/server-clock'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import { readFileSync } from 'node:fs'
import EmailSettingsCard from '../../../app/components/admin/EmailSettingsCard.vue'
import SecretsCard from '../../../app/components/admin/SecretsCard.vue'
import SystemPage from '../../../app/pages/admin/system.vue'
import StopPage from '../../../app/pages/mail/stop.vue'
import MailStatusLine from '../../../app/components/admin/MailStatusLine.vue'
import { adminMailErrorText } from '../../../app/composables/useAdminMailError'

const STUBS = {
  UiCard: { template: '<div v-bind="$attrs"><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiButton: { props: ['type'], template: '<button :type="type ?? \'button\'" v-bind="$attrs"><slot /></button>' },
  UiFetchErrorBanner: { props: ['error'], template: '<div v-if="error" data-testid="fetch-error-banner">failed</div>' },
}

const SETTINGS = {
  route: 'smtp', smtpHost: 'smtp.example.com', smtpPort: 587, smtpUsername: 'alerts', acsEndpoint: '',
  fromAddress: 'ts@example.com', fromName: 'TokenScope', dailyLimit: 2000, summaryHourUtc: 21, weeklyDay: 0,
}
const MAIL = {
  source: 'admin',
  settings: SETTINGS,
  status: { state: 'on', lastSentAt: '2026-11-21T20:58:00Z' },
  password: { set: true, lastSetAt: '2026-11-21T10:00:00Z', lastSetBy: 'A. Admin' },
  updatedBy: null,
  updatedAt: null,
}
const SECRETS = {
  writable: true,
  reason: null,
  secrets: [
    { name: 'mail-smtp-password', usedFor: 'Signing in to the mail relay', set: true, lastSetAt: '2026-11-21T10:40:00Z', lastSetBy: 'A. Admin', generatable: false, rotateWarning: null },
    { name: 'mail-stop-link-secret', usedFor: 'Signing "stop these emails" links', set: false, lastSetAt: null, lastSetBy: null, generatable: true, rotateWarning: 'Stop links in emails already sent will stop working.' },
  ],
}

let fetchMock: ReturnType<typeof vi.fn>
function api(routes: Record<string, unknown>) {
  fetchMock = vi.fn(async (url: string, opts?: { method?: string }) => {
    const r = routes[`${opts?.method ?? 'GET'} ${url}`]
    if (r instanceof Error) throw r
    if (typeof r === 'function') return (r as () => unknown)()
    return r
  })
  vi.stubGlobal('$fetch', fetchMock)
}
function httpError(statusCode: number, detail: string) {
  return Object.assign(new Error(detail), { statusCode, data: { statusMessage: detail } })
}

beforeEach(() => {
  vi.unstubAllGlobals()
})

describe('EmailSettingsCard', () => {
  const mountCard = async (mail: unknown = MAIL) => {
    api({ 'GET /api/v1/admin/mail': mail })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    return w
  }

  it('shows on, with when it last sent, and where the settings came from', async () => {
    const w = await mountCard()
    expect(w.get('[data-testid="admin-email-status"]').text()).toMatch(/On, last sent .*2026/)
    expect(w.get('[data-testid="admin-email-source"]').text()).toBe('Set in admin.')
    expect(w.get('[data-testid="admin-email-password"]').text()).toContain('set')
    expect(w.get('[data-testid="admin-email-password"]').text()).toContain('by A. Admin')
    expect((w.get('[data-testid="admin-email-host"]').element as HTMLInputElement).value).toBe('smtp.example.com')
  })

  it.each([
    [{ state: 'off' }, /Off\./],
    [{ state: 'incomplete', missing: ['smtpHost', 'password'] }, /missing: relay host, password/],
    [{ state: 'vault-unreachable' }, /Cannot reach the secret store/],
  ])('status %j', async (status, re) => {
    const w = await mountCard({ ...MAIL, status })
    expect(w.get('[data-testid="admin-email-status"]').text()).toMatch(re)
  })

  it('says it is from the deployment until first saved', async () => {
    const w = await mountCard({ ...MAIL, source: 'deployment' })
    expect(w.get('[data-testid="admin-email-source"]').text()).toContain('From the deployment')
  })

  it('password row reads the three non-date states', async () => {
    for (const [p, re] of [
      [{ set: false, lastSetAt: null, lastSetBy: null }, /not set/],
      [{ set: true, lastSetAt: '2026-11-01T00:00:00Z', lastSetBy: 'deploy' }, /set at deploy/],
      [{ set: true, lastSetAt: null, lastSetBy: 'outside' }, /set outside TokenScope/],
    ] as const) {
      const w = await mountCard({ ...MAIL, password: p })
      expect(w.get('[data-testid="admin-email-password"]').text()).toMatch(re)
    }
  })

  it('the ACS route shows the endpoint, not host, port or user name', async () => {
    const w = await mountCard({ ...MAIL, settings: { ...SETTINGS, route: 'acs', acsEndpoint: 'https://acs.example.com' } })
    expect(w.find('[data-testid="admin-email-acs"]').exists()).toBe(true)
    expect(w.find('[data-testid="admin-email-host"]').exists()).toBe(false)
    expect(w.find('[data-testid="admin-email-user"]').exists()).toBe(false)
  })

  it('Save sends the settings, an empty limit as null, and shows the server refusal', async () => {
    const w = await mountCard()
    await w.get('[data-testid="admin-email-limit"]').setValue('')
    api({ 'GET /api/v1/admin/mail': MAIL, 'PUT /api/v1/admin/mail': httpError(400, 'smtpHost is not a valid host name') })
    await w.get('form').trigger('submit')
    await flushPromises()
    const put = fetchMock.mock.calls.find((c) => c[1]?.method === 'PUT')!
    expect(put[1].body.dailyLimit).toBeNull()
    expect(put[1].body.smtpPort).toBe(587)
    expect(w.get('[data-testid="admin-email-save-error"]').text()).toContain('not a valid host name')
  })

  it('Save shows the saved state from the response', async () => {
    const w = await mountCard()
    api({ 'PUT /api/v1/admin/mail': { ...MAIL, source: 'admin' } })
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[data-testid="admin-email-saved"]').text()).toContain('Saved')
  })

  it('test email: success names the address, failure shows the relay text, 429 says wait', async () => {
    const w = await mountCard()
    api({ 'POST /api/v1/admin/mail/test': { ok: true, to: 'me@example.com' } })
    await w.get('[data-testid="admin-email-test"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="admin-email-test-result"]').text()).toBe('Test email sent to me@example.com')

    api({ 'POST /api/v1/admin/mail/test': { ok: false, error: '535 authentication failed' } })
    await w.get('[data-testid="admin-email-test"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="admin-email-test-result"]').text()).toBe('535 authentication failed')

    api({ 'POST /api/v1/admin/mail/test': httpError(429, 'rate limited') })
    await w.get('[data-testid="admin-email-test"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="admin-email-test-result"]').text()).toContain('Wait a minute')
  })

  it('a failed load shows the error banner, not an empty form', async () => {
    api({ 'GET /api/v1/admin/mail': httpError(500, 'boom') })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.find('[data-testid="fetch-error-banner"]').exists()).toBe(true)
    expect(w.find('form').exists()).toBe(false)
  })
})

describe('SecretsCard', () => {
  const mountCard = async (secrets: unknown = SECRETS) => {
    api({ 'GET /api/v1/admin/secrets': secrets, 'PUT /api/v1/admin/secrets/mail-smtp-password': { name: 'mail-smtp-password', lastSetAt: 'x' }, 'PUT /api/v1/admin/secrets/mail-stop-link-secret': { name: 'mail-stop-link-secret', lastSetAt: 'x' } })
    const w = mount(SecretsCard, { global: { stubs: STUBS } })
    await flushPromises()
    return w
  }

  it('lists rows from the API: Rotate when set, Set when absent', async () => {
    const w = await mountCard()
    expect(w.get('[data-testid="admin-secret-open-mail-smtp-password"]').text()).toBe('Rotate')
    expect(w.get('[data-testid="admin-secret-open-mail-stop-link-secret"]').text()).toBe('Set')
    expect(w.get('[data-testid="admin-secret-mail-stop-link-secret"]').text()).toContain('Not set')
  })

  it.each([
    ['no-vault', 'Set by the deployment; cannot be changed here.'],
    ['no-writer', 'This deployment has no secret writer; see the install guide.'],
  ])('read-only because %s: says why, no buttons', async (reason, text) => {
    const w = await mountCard({ ...SECRETS, writable: false, reason })
    expect(w.get('[data-testid="admin-secrets-readonly"]').text()).toBe(text)
    expect(w.find('[data-testid^="admin-secret-open-"]').exists()).toBe(false)
  })

  it('paste-only secret: no generate option; the value is password-typed, sent in the body only, then cleared', async () => {
    const w = await mountCard()
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    expect(w.find('[data-testid="admin-secret-mode-generate"]').exists()).toBe(false)
    const input = w.get('[data-testid="admin-secret-value"]')
    expect(input.attributes('type')).toBe('password')
    await input.setValue('s3cr3t-value')
    await w.get('form').trigger('submit')
    await flushPromises()
    const put = fetchMock.mock.calls.find((c) => c[1]?.method === 'PUT')!
    expect(put[0]).toBe('/api/v1/admin/secrets/mail-smtp-password')
    expect(put[0]).not.toContain('s3cr3t')
    expect(put[1].body).toEqual({ value: 's3cr3t-value' })
    expect(w.find('[data-testid="admin-secret-panel"]').exists()).toBe(false)
    expect(w.html()).not.toContain('s3cr3t-value')
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    expect((w.get('[data-testid="admin-secret-value"]').element as HTMLInputElement).value).toBe('')
  })

  it('a refused write clears the value and shows the server text', async () => {
    const w = await mountCard()
    api({ 'GET /api/v1/admin/secrets': SECRETS, 'PUT /api/v1/admin/secrets/mail-smtp-password': httpError(403, "this TokenScope's writer has no permission on mail-smtp-password") })
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    await w.get('[data-testid="admin-secret-value"]').setValue('topsecret')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[data-testid="admin-secret-error"]').text()).toContain('no permission')
    expect((w.get('[data-testid="admin-secret-value"]').element as HTMLInputElement).value).toBe('')
    expect(w.html()).not.toContain('topsecret')
  })

  it('cancel clears a half-typed value', async () => {
    const w = await mountCard()
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    await w.get('[data-testid="admin-secret-value"]').setValue('half-typed')
    await w.get('[data-testid="admin-secret-cancel"]').trigger('click')
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    expect((w.get('[data-testid="admin-secret-value"]').element as HTMLInputElement).value).toBe('')
  })

  it('generatable secret defaults to Generate, shows the warning, and sends {generate:true}', async () => {
    const w = await mountCard()
    await w.get('[data-testid="admin-secret-open-mail-stop-link-secret"]').trigger('click')
    expect(w.find('[data-testid="admin-secret-value"]').exists()).toBe(false)
    expect(w.get('[data-testid="admin-secret-warning"]').text()).toContain('Stop links')
    await w.get('form').trigger('submit')
    await flushPromises()
    const put = fetchMock.mock.calls.find((c) => c[1]?.method === 'PUT')!
    expect(put[1].body).toEqual({ generate: true })
    expect(w.emitted('changed')).toHaveLength(1)
  })
})

describe('System page gating', () => {
  function mountPage(role: string) {
    const calls: string[] = []
    api({})
    fetchMock.mockImplementation(async (url: string) => {
      calls.push(url)
      return url.endsWith('/secrets') ? SECRETS : MAIL
    })
    vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
    vi.stubGlobal('definePageMeta', () => {})
    vi.stubGlobal('useFetch', () => ({ data: ref(null), error: ref(null) }))
    stubServerClock('2026-11-11T10:00:00Z')
    vi.stubGlobal('useLazyFetch', (url: string | (() => string)) => ({
      data: ref((typeof url === 'function' ? url() : url) !== '/api/v1/admin/settings' ? null : {
        auth: { devMode: false, allowPersonaOverride: false, bootstrapAdminConfigured: true, deployEnv: 'dev', demoCapable: false },
        build: { commitSha: null },
        sessionStore: { driver: 'x', durable: true, reachable: true, error: null, sessions: 1, probes: 1, newestSessionAt: null },
        entra: { tenantId: '', clientId: '', redirectUri: '' },
        features: {}, region: null, nodeEnv: 'test',
      }),
      error: ref(null),
      refresh: vi.fn(),
    }))
    const w = mount(SystemPage, {
      global: {
        stubs: { ...STUBS, UiPageHead: true, UiBadge: true, NuxtLink: true, AdminPageSkeleton: true },
        components: { AdminEmailSettingsCard: EmailSettingsCard, AdminSecretsCard: SecretsCard },
      },
    })
    return { w, calls }
  }

  it('a platform admin gets both cards and their fetches', async () => {
    const { w, calls } = mountPage('platform-admin')
    await flushPromises()
    expect(w.find('[data-testid="admin-email-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="admin-secrets-card"]').exists()).toBe(true)
    expect(calls).toContain('/api/v1/admin/mail')
    expect(calls).toContain('/api/v1/admin/secrets')
  })

  it('a region admin gets neither card and no fetch', async () => {
    const { w, calls } = mountPage('admin')
    await flushPromises()
    expect(w.find('[data-testid="admin-email-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="admin-secrets-card"]').exists()).toBe(false)
    expect(calls).toEqual([])
  })
})

describe('refusal wording', () => {
  it('a persona override gets its own sentence; other refusals show the server detail', () => {
    expect(adminMailErrorText({ data: { data: { reason: 'persona-override' } } }, 'x')).toBe('Not available while viewing as another person.')
    expect(adminMailErrorText({ data: { data: { reason: 'vault-unreachable', detail: 'The secret store did not answer.' } } }, 'x')).toBe('The secret store did not answer.')
  })
  it('missing setting names read as the form labels', async () => {
    api({ 'GET /api/v1/admin/mail': { ...MAIL, status: { state: 'incomplete', missing: ['smtpHost', 'stopLinkSecret'] } } })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.get('[data-testid="admin-email-status"]').text()).toContain('missing: relay host, stop link secret')
  })
})

describe('stop page, secret store down', () => {
  it('says it could not check the link', async () => {
    vi.stubGlobal('definePageMeta', () => {})
    vi.stubGlobal('useHead', () => {})
    vi.stubGlobal('useRoute', () => ({ query: { t: 'abc' } }))
    vi.stubGlobal('useLazyFetch', () => ({ data: ref({ state: 'try-again' }), status: ref('success') }))
    const w = mount(StopPage, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.get('[data-testid="mail-stop-try-again"]').text()).toContain('We could not check this link just now. Try again in a few minutes.')
  })
})

describe('Diagnostics mail line', () => {
  function mountLine(role: string, mail: unknown) {
    vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
    vi.stubGlobal('useLazyFetch', () => ({ data: ref(mail), error: ref(null), refresh: vi.fn() }))
    return mount(MailStatusLine, { global: { stubs: STUBS } })
  }
  const MAILDIAG = { status: 'vault-unreachable', missing: [], lastRun: null }
  it('shows vault-unreachable; the writer check runs only on the button, by POST', async () => {
    api({ 'POST /api/v1/admin/diagnostics/secret-writer': { state: 'too-broad', checks: [{ check: 'read is refused', ok: false, detail: 'it read' }] } })
    const w = mountLine('platform-admin', MAILDIAG)
    expect(w.get('[data-testid="diag-mail-status"]').text()).toContain('secret store could not be reached')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.text()).toContain('Each check tries one write the writer should be refused.')
    await w.get('[data-testid="diag-secret-writer-run"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v1/admin/diagnostics/secret-writer')
    expect(fetchMock.mock.calls[0]![1].method).toBe('POST')
    expect(w.get('[data-testid="diag-secret-writer"]').text()).toContain('too much access')
    expect(w.get('[data-testid="diag-secret-writer"]').text()).toContain('Fail: read is refused')
  })
  it('a region admin has no writer button', () => {
    const w = mountLine('admin', { status: 'not-configured', missing: [], lastRun: null })
    expect(w.find('[data-testid="diag-secret-writer-run"]').exists()).toBe(false)
  })
})

describe('second fix pass', () => {
  it('a failed writer recheck clears the earlier result', async () => {
    vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin' }) }))
    vi.stubGlobal('useLazyFetch', () => ({ data: ref({ status: 'not-configured', missing: [], lastRun: null }), error: ref(null), refresh: vi.fn() }))
    api({ 'POST /api/v1/admin/diagnostics/secret-writer': { state: 'ok', checks: [] } })
    const w = mount(MailStatusLine, { global: { stubs: STUBS } })
    await w.get('[data-testid="diag-secret-writer-run"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="diag-secret-writer"]').text()).toContain('checked')
    api({ 'POST /api/v1/admin/diagnostics/secret-writer': httpError(500, 'boom') })
    await w.get('[data-testid="diag-secret-writer-run"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="diag-secret-writer"]').exists()).toBe(false)
    expect(w.get('[data-testid="diag-secret-writer-error"]').text()).toContain('boom')
  })
  it('recorded:false on a secret save says so', async () => {
    api({ 'GET /api/v1/admin/secrets': SECRETS, 'PUT /api/v1/admin/secrets/mail-stop-link-secret': { name: 'mail-stop-link-secret', lastSetAt: 'x', recorded: false } })
    const w = mount(SecretsCard, { global: { stubs: STUBS } })
    await flushPromises()
    await w.get('[data-testid="admin-secret-open-mail-stop-link-secret"]').trigger('click')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[data-testid="admin-secrets-done"]').text()).toBe('Saved, but recording who changed it failed. Tell your platform team.')
  })
})

describe('unknown outcome', () => {
  it('a 504 outcome-unknown closes the panel, re-reads the rows and offers no retry', async () => {
    api({ 'GET /api/v1/admin/secrets': SECRETS, 'PUT /api/v1/admin/secrets/mail-smtp-password': Object.assign(new Error('x'), { statusCode: 504, data: { data: { reason: 'outcome-unknown', detail: 'We could not tell if it was saved.' } } }) })
    const w = mount(SecretsCard, { global: { stubs: STUBS } })
    await flushPromises()
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    await w.get('[data-testid="admin-secret-value"]').setValue('pw-unknown')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.find('[data-testid="admin-secret-panel"]').exists()).toBe(false)
    expect(w.get('[data-testid="admin-secrets-unknown"]').text()).toBe('We could not tell if it was saved.')
    expect(fetchMock.mock.calls.filter((c) => !c[1]?.method).length).toBe(2)
    expect(w.html()).not.toContain('pw-unknown')
  })
})

describe('review fixes', () => {
  it('a refresh keeps a dirty form but updates the password row; a clean form is replaced', async () => {
    api({ 'GET /api/v1/admin/mail': MAIL })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    await w.get('[data-testid="admin-email-host"]').setValue('typing.example.com')
    api({ 'GET /api/v1/admin/mail': { ...MAIL, settings: { ...SETTINGS, smtpHost: 'server.example.com' }, password: { set: true, lastSetAt: null, lastSetBy: 'deploy' } } })
    await (w.vm as unknown as { refresh: () => Promise<void> }).refresh()
    await flushPromises()
    expect((w.get('[data-testid="admin-email-host"]').element as HTMLInputElement).value).toBe('typing.example.com')
    expect(w.get('[data-testid="admin-email-password"]').text()).toContain('set at deploy')
    expect(w.get('[data-testid="admin-email-test"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="admin-email-host"]').setValue('smtp.example.com')
    expect(w.get('[data-testid="admin-email-test"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="admin-email-host"]').setValue('server.example.com')
    api({ 'GET /api/v1/admin/mail': { ...MAIL, settings: { ...SETTINGS, smtpHost: 'other.example.com' } } })
    await (w.vm as unknown as { refresh: () => Promise<void> }).refresh()
    await flushPromises()
    expect((w.get('[data-testid="admin-email-host"]').element as HTMLInputElement).value).toBe('other.example.com')
  })
  it('the value input is read-only while saving and a value typed meanwhile does not survive', async () => {
    let release!: () => void
    api({ 'GET /api/v1/admin/secrets': SECRETS, 'PUT /api/v1/admin/secrets/mail-smtp-password': () => new Promise((r) => { release = () => r({ name: 'mail-smtp-password', lastSetAt: 'x' }) }) })
    const w = mount(SecretsCard, { global: { stubs: STUBS } })
    await flushPromises()
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    await w.get('[data-testid="admin-secret-value"]').setValue('first')
    await w.get('form').trigger('submit')
    await flushPromises()
    const input = w.get('[data-testid="admin-secret-value"]')
    expect(input.attributes('readonly')).toBeDefined()
    await input.setValue('typed-meanwhile')
    release()
    await flushPromises()
    await w.get('[data-testid="admin-secret-open-mail-smtp-password"]').trigger('click')
    expect((w.get('[data-testid="admin-secret-value"]').element as HTMLInputElement).value).toBe('')
    expect(w.html()).not.toContain('typed-meanwhile')
  })
})

describe('fix pass', () => {
  it('the test button waits while the form differs from the saved settings', async () => {
    api({ 'GET /api/v1/admin/mail': MAIL })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.get('[data-testid="admin-email-test"]').attributes('disabled')).toBeUndefined()
    expect(w.find('[data-testid="admin-email-test-hint"]').exists()).toBe(false)
    await w.get('[data-testid="admin-email-host"]').setValue('other.example.com')
    expect(w.get('[data-testid="admin-email-test"]').attributes('disabled')).toBeDefined()
    expect(w.get('[data-testid="admin-email-test-hint"]').text()).toBe('Save first: the test uses the saved settings.')
    await w.get('[data-testid="admin-email-host"]').setValue('smtp.example.com')
    expect(w.get('[data-testid="admin-email-test"]').attributes('disabled')).toBeUndefined()
  })
  it('an empty limit box matches a saved null limit (not dirty)', async () => {
    api({ 'GET /api/v1/admin/mail': { ...MAIL, settings: { ...SETTINGS, dailyLimit: null } } })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.get('[data-testid="admin-email-test"]').attributes('disabled')).toBeUndefined()
  })
  it('a password set for another relay reads as that, in the status and the password row', async () => {
    api({ 'GET /api/v1/admin/mail': { ...MAIL, status: { state: 'incomplete', missing: ['passwordForOtherRelay'] } } })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.get('[data-testid="admin-email-status"]').text()).toContain('set it again in Secrets')
    expect(w.get('[data-testid="admin-email-password"]').text()).toContain('set for a different relay host, port or user name')
  })
  it('the ACS endpoint shows its hint', async () => {
    api({ 'GET /api/v1/admin/mail': { ...MAIL, settings: { ...SETTINGS, route: 'acs', acsEndpoint: '' } } })
    const w = mount(EmailSettingsCard, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.get('#mail-acs-hint').text()).toBe('https://<name>.<region>.communication.azure.com (the Keys page, Endpoint)')
  })
  it('the Secrets intro says the relay password is tied to its relay', async () => {
    api({ 'GET /api/v1/admin/secrets': SECRETS })
    const w = mount(SecretsCard, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.text()).toContain('The relay password works only with the relay host, port and user name it was set for.')
  })
})

describe('no moustache inside a static attribute, in the new cards', () => {
  it.each(['EmailSettingsCard', 'SecretsCard'])('%s binds every interpolated attribute', (name) => {
    const src = readFileSync(`app/components/admin/${name}.vue`, 'utf8')
    const bad = src.split('\n').filter((l) => /(?<![:\w-])\b[a-z][a-z0-9-]*="[^"]*\{\{[^"]*\}\}[^"]*"/.test(l))
    expect(bad).toEqual([])
  })
})
