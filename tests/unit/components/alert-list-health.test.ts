// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import AlertList from '../../../app/components/alerts/AlertList.vue'
import type { AlertListLine } from '../../../shared/alerts/menus'

const STUBS = {
  UiCard: { template: '<section><slot /></section>' },
  UiEyebrow: { template: '<h2><slot /></h2>' },
  UiButton: { template: '<button type="button" @click="$emit(\'click\')"><slot /></button>' },
  UiFetchErrorBanner: { template: '<div />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
  AlertsSendToPerson: { props: ['kind', 'subjectKey', 'testid', 'preset'], template: '<div data-testid="send-panel">{{ preset ? preset.name : "nobody" }}</div>' },
}

function line(over: Partial<AlertListLine> = {}): AlertListLine {
  return {
    kind: 'ops-alert',
    label: 'Service alert',
    subjectKey: 'ops:attribution-stall',
    conditionId: '9a1e0000-0000-4000-8000-0000000000c1',
    projectId: null,
    regionId: null,
    teammateId: null,
    line: 'TokenScope ops alert: attribution-stall is critical',
    href: null,
    facts: { condition: 'attribution-stall', severity: 'critical' },
    openedAt: '2026-11-18T08:00:00Z',
    lastSeenAt: '2026-11-18T09:00:00Z',
    clearedAt: null,
    episodes: 1,
    sent: [],
    countKey: `${over.kind ?? 'ops-alert'}:${over.subjectKey ?? 'ops:attribution-stall'}`,
    ...over,
  }
}

const DEVICE = line({
  kind: 'attribution-gap',
  label: 'Device behind',
  subjectKey: 'instance:1',
  teammateId: '9a1e0000-0000-4000-8000-0000000000a1',
  line: "Phil Hawkshaw's device Phil's laptop is sending usage that is not reaching reports (49 days behind)",
  facts: { teammate: 'phil@example.test', gap_hours: 1176 },
  countKey: 'attribution-gap:instance:1',
})

function mountHealth(lines: AlertListLine[]) {
  const refresh = vi.fn(async () => {})
  vi.stubGlobal('useLazyFetch', () => ({
    data: ref({ title: '', lines }),
    error: ref(null),
    status: ref('success'),
    refresh,
  }))
  return { w: mount(AlertList, { props: { menu: 'admin-diagnostics', variant: 'health' }, global: { stubs: STUBS } }), refresh }
}

afterEach(() => vi.unstubAllGlobals())

describe('AlertList, health variant', () => {
  it('says there is nothing open when there is nothing open', () => {
    const { w } = mountHealth([])
    expect(w.get('[data-testid="alert-list-admin-diagnostics-empty"]').text()).toContain('Nothing needs attention')
    expect(w.get('[data-testid="health-open-devices"]').text()).toContain('No device problems.')
    expect(w.get('[data-testid="health-open-service"]').text()).toContain('No open service problems.')
  })

  it('open service alerts read as sentences, with no code name', () => {
    const { w } = mountHealth([line()])
    const text = w.get('[data-testid="health-open-service"]').text()
    expect(text).toContain('Usage stopped reaching reports.')
    expect(text).not.toContain('attribution-stall')
    expect(w.get('h2').text()).toBe('Open now · 1')
  })

  it('a device alert sits under Devices with a button that names the person', async () => {
    const { w } = mountHealth([DEVICE, line()])
    const dev = w.get('[data-testid="health-open-devices"]')
    expect(dev.text()).toContain("Phil Hawkshaw's device Phil's laptop is sending usage that is not reaching reports, 49 days behind.")
    const btn = dev.get('[data-testid="alert-line-send-attribution-gap"]')
    expect(btn.text()).toBe('Send to Phil')
    await btn.trigger('click')
    expect(w.get('[data-testid="send-panel"]').text()).toBe('Phil Hawkshaw')
    expect(w.get('[data-testid="health-open-service"]').text()).not.toContain('Phil')
  })

  it('cleared lines are only in the resolved fold, one line each, and not counted as open', async () => {
    const cleared = line({ subjectKey: 'ops:worker-fleet', facts: { condition: 'worker-fleet' }, clearedAt: '2026-11-19T00:00:00Z', countKey: 'ops-alert:ops:worker-fleet' })
    const { w } = mountHealth([cleared])
    expect(w.get('h2').text()).toBe('Open now')
    expect(w.get('[data-testid="health-open-service"]').text()).toContain('No open service problems.')
    expect(w.find('[data-testid="alert-line-resolved"]').exists()).toBe(false)
    const fold = w.get('[data-testid="health-resolved"]')
    expect(fold.text()).toContain('Resolved this week · 1')
    ;(fold.element as HTMLDetailsElement).open = true
    await fold.trigger('toggle')
    expect(w.get('[data-testid="alert-line-resolved"]').text()).toContain('scheduled jobs are failing')
  })
})

describe('the Health page', () => {
  const SRC = readFileSync(resolve(__dirname, '../../../app/pages/admin/diagnostics.vue'), 'utf8')
  const SCRIPT = SRC.slice(0, SRC.indexOf('<template>'))

  it('reads only the snapshot on first paint; every other probe waits for its line', () => {
    expect([...SCRIPT.matchAll(/immediate: isAdmin\.value/g)].length).toBe(1)
    expect(SCRIPT).toMatch(/useLazyFetch<DiagResp \| null>\('\/api\/v1\/admin\/diagnostics',[\s\S]*?immediate: isAdmin\.value/)
  })

  it('uses the health reading of the alert list and keeps the page hooks', () => {
    expect(SRC).toContain('<AlertsAlertList menu="admin-diagnostics" variant="health" />')
    expect(SRC).toContain('data-admin-page="/admin/diagnostics"')
    expect(SRC).toContain('data-testid="admin-diagnostics"')
    expect(SRC).toContain('data-testid="admin-health-support"')
  })

  it('keeps the engineer checks behind For support, not in the healthy list', () => {
    const ok = SRC.slice(SRC.indexOf('data-testid="admin-health-ok"'), SRC.indexOf('data-testid="admin-health-support"'))
    for (const id of ['admin-diag-network', 'admin-diag-otel', 'admin-diag-rls', 'admin-diag-wire-shape', 'admin-support-secret-writer']) {
      expect(ok, id).not.toContain(id)
      expect(SRC, id).toContain(id)
    }
  })

  it('worker counters use plain words', () => {
    expect(SCRIPT).not.toContain('reader saw')
  })
})
