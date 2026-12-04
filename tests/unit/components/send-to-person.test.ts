// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import SendToPerson from '../../../app/components/alerts/SendToPerson.vue'

vi.mock('../../../app/composables/useDebouncedSearch', () => ({
  useDebouncedSearch: (o: { search: (q: string) => Promise<unknown>; apply: (r: unknown) => void }) => ({
    run: async (q: string) => o.apply(await o.search(q)),
    cancel: () => {},
    pending: { value: false },
  }),
}))

const STUBS = {
  UiWarning: { template: '<div role="alert"><slot /></div>' },
  UiButton: { props: ['disabled'], template: '<button type="button" :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' } }
const ADA = { id: '9a1e0000-0000-4000-8000-000000000001', name: 'Ada Lovelace', email: 'ada@x.test' }

let calls: { url: string; body?: Record<string, unknown> }[]
function mountIt(warning: string | null, summary?: string) {
  calls = []
  vi.stubGlobal('$fetch', async (url: string, opts?: { body?: Record<string, unknown> }) => {
    calls.push({ url, body: opts?.body })
    if (url.startsWith('/api/v1/admin/alerts/people')) return { people: [ADA] }
    return { warning, summary, sent: !!opts?.body?.confirm }
  })
  return mount(SendToPerson, { props: { kind: 'sync-conflict', subjectKey: 'sync-conflict:1', testid: 'snd' }, global: { stubs: STUBS } })
}

afterEach(() => vi.unstubAllGlobals())

async function pickAda(w: ReturnType<typeof mountIt>) {
  await w.find('[data-testid="snd-search"]').setValue('ada')
  await w.find('[data-testid="snd-search"]').trigger('input')
  await flushPromises()
  await w.find(`[data-testid="snd-pick-${ADA.id}"]`).trigger('click')
  await flushPromises()
}

describe('SendToPerson', () => {
  it('picking a person only checks: nothing is sent until Send', async () => {
    const w = mountIt(null)
    await pickAda(w)
    expect(calls.filter((c) => c.url === '/api/v1/admin/alerts/send')).toEqual([
      { url: '/api/v1/admin/alerts/send', body: { kind: 'sync-conflict', subjectKey: 'sync-conflict:1', teammateId: ADA.id, confirm: false } },
    ])
    await w.find('[data-testid="snd-send"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.body).toMatchObject({ teammateId: ADA.id, confirm: true })
    expect(w.emitted('sent')![0]).toEqual(['Ada Lovelace'])
  })

  it('someone who cannot open the page: the warning first, and Send waits for a note', async () => {
    const warning = 'They cannot open this page. They will see only this note.'
    const w = mountIt(warning)
    await pickAda(w)
    expect(w.find('[data-testid="snd-warning"]').text()).toBe(warning)
    expect(w.find('[data-testid="snd-warning"]').attributes('role')).toBe('alert')
    expect(w.find('[data-testid="snd-send"]').attributes('disabled')).toBeDefined()
    await w.find('[data-testid="snd-note"]').setValue('Please check the bill')
    expect(w.find('[data-testid="snd-send"]').attributes('disabled')).toBeUndefined()
    await w.find('[data-testid="snd-send"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.body).toMatchObject({ confirm: true, note: 'Please check the bill', acknowledged_warning: warning })
  })

  it('the note starts as the item\'s summary, so Send is allowed at once, and the person can still edit it', async () => {
    const w = mountIt('They cannot open this page. They will see only this note.', 'A sync conflict')
    await pickAda(w)
    expect((w.find('[data-testid="snd-note"]').element as HTMLTextAreaElement).value).toBe('A sync conflict')
    expect(w.find('[data-testid="snd-send"]').attributes('disabled')).toBeUndefined()
    await w.find('[data-testid="snd-send"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.body).toMatchObject({ confirm: true, note: 'A sync conflict' })
  })
})
