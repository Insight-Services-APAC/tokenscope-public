import { describe, it, expect } from 'vitest'
import {
  ADMIN_HEALTH_KINDS,
  OPS_CONDITION_SENTENCES,
  deviceParts,
  healthAlertSentence,
  isDeviceAlert,
  partitionHealthAlerts,
  type HealthAlertFacts,
} from '../../../shared/alerts/admin-health-sentences'
import { ALERT_KINDS } from '../../../shared/alerts/kinds'
import { OPS_ALERT_CONDITION } from '../../../shared/ops-alert/conditions'
import { WORKER_LABELS } from '../../../shared/workers/worker-labels'

const CODE_NAMES = [...ALERT_KINDS.map((k) => k.kind), ...Object.values(OPS_ALERT_CONDITION), ...Object.keys(WORKER_LABELS)]
const hasCodeName = (s: string) => CODE_NAMES.some((n) => new RegExp(`(^|[^A-Za-z0-9-])${n}($|[^A-Za-z0-9-])`).test(s))
const EM_DASH = '—'

function line(kind: string, facts: Record<string, unknown> = {}, over: Partial<HealthAlertFacts> = {}): HealthAlertFacts {
  const k = ALERT_KINDS.find((x) => x.kind === kind)
  return { kind, label: k?.label ?? 'Label', line: 'server line', facts, teammateId: null, ...over }
}

describe('Health alert sentences', () => {
  it('derives the kinds from the registry and knows the five today', () => {
    expect([...ADMIN_HEALTH_KINDS].sort()).toEqual(
      ['attribution-gap', 'joiner-selection-cap', 'm365-report-changed', 'ops-alert', 'read-path-stale'].sort(),
    )
  })

  it('every kind on the admin-diagnostics menu has a sentence that is not just its label', () => {
    for (const kind of ADMIN_HEALTH_KINDS) {
      const facts = kind === 'ops-alert' ? { condition: 'attribution-stall' } : { gap_hours: 50, cap: 500 }
      const s = healthAlertSentence(line(kind, facts))
      const k = ALERT_KINDS.find((x) => x.kind === kind)!
      expect(s, kind).not.toBe(k.label)
      expect(s.length, kind).toBeGreaterThan(10)
    }
  })

  it('every ops-alert condition has a sentence', () => {
    for (const key of Object.values(OPS_ALERT_CONDITION)) {
      expect(typeof OPS_CONDITION_SENTENCES[key], key).toBe('function')
      expect(OPS_CONDITION_SENTENCES[key](null).length, key).toBeGreaterThan(10)
    }
    expect(Object.keys(OPS_CONDITION_SENTENCES).sort()).toEqual(Object.values(OPS_ALERT_CONDITION).sort())
  })

  it('no sentence contains a code name or an em dash', () => {
    const all: string[] = []
    for (const key of Object.values(OPS_ALERT_CONDITION)) {
      all.push(healthAlertSentence(line('ops-alert', { condition: key, severity: 'critical', count: 3 })))
      all.push(healthAlertSentence(line('ops-alert', { condition: key })))
    }
    for (const w of Object.keys(WORKER_LABELS)) all.push(healthAlertSentence(line('ops-alert', { condition: `worker:${w}` })))
    all.push(healthAlertSentence(line('ops-alert', { condition: 'worker:not-a-real-worker' })))
    all.push(healthAlertSentence(line('ops-alert', {})))
    all.push(healthAlertSentence(line('attribution-gap', { gap_hours: 1176 }, { line: "Phil Hawkshaw's device MacBook-Pro is sending usage that is not reaching reports (49 days behind)" })))
    all.push(healthAlertSentence(line('read-path-stale')))
    all.push(healthAlertSentence(line('joiner-selection-cap', { cap: 500 })))
    all.push(healthAlertSentence(line('joiner-selection-cap', {})))
    all.push(healthAlertSentence(line('m365-report-changed', { read: 'credits' })))
    for (const s of all) {
      expect(hasCodeName(s), s).toBe(false)
      expect(s, s).not.toContain(EM_DASH)
    }
  })

  it('a worker condition names the worker in plain words', () => {
    expect(healthAlertSentence(line('ops-alert', { condition: 'worker:alert-mail' }))).toBe('Alert emails has failed repeatedly.')
    expect(healthAlertSentence(line('ops-alert', { condition: 'worker:alert-mail', reason: 'worker-partly-failing' }))).toBe(
      'Alert emails still runs, but part of its work keeps failing.',
    )
  })

  it('an unknown condition or kind falls back to the label, never to the code key', () => {
    const s = healthAlertSentence(line('ops-alert', { condition: 'brand-new-condition' }))
    expect(s).toBe('Service alert')
    expect(healthAlertSentence(line('some-future-kind', {}, { label: 'Something new' }))).toBe('Something new')
  })

  it('the worker-fleet sentence uses the count when there is one', () => {
    expect(healthAlertSentence(line('ops-alert', { condition: 'worker-fleet', count: 1 }))).toBe('1 scheduled job is failing.')
    expect(healthAlertSentence(line('ops-alert', { condition: 'worker-fleet', count: 4 }))).toBe('4 scheduled jobs are failing.')
  })
})

describe('device alerts', () => {
  const l = line('attribution-gap', { gap_hours: 1176, teammate: 'phil@example.test' }, {
    line: "Phil Hawkshaw's device Phil's laptop is sending usage that is not reaching reports (49 days behind)",
  })

  it('reads the person, device and distance from the line and facts', () => {
    const p = deviceParts(l)
    expect(p.owner).toBe('Phil Hawkshaw')
    expect(p.firstName).toBe('Phil')
    expect(p.device).toBe("Phil's laptop")
    expect(p.behind).toBe('49 days behind')
    expect(healthAlertSentence(l)).toBe("Phil Hawkshaw's device Phil's laptop is sending usage that is not reaching reports, 49 days behind.")
  })

  it('falls back to the email when the line has no owner, and to hours under a day', () => {
    const p = deviceParts({ line: 'odd', facts: { teammate: 'ollie.flavel@example.test', gap_hours: 7 } })
    expect(p.owner).toBe('ollie.flavel@example.test')
    expect(p.firstName).toBe('Ollie')
    expect(p.device).toBeNull()
    expect(p.behind).toBe('7 hours behind')
  })

  it('singular day', () => {
    expect(deviceParts({ line: '', facts: { gap_hours: 30 } }).behind).toBe('1 day behind')
  })
})

describe('partitionHealthAlerts', () => {
  it('splits open devices, open service and resolved, keeping order', () => {
    const rows = [
      { kind: 'attribution-gap', clearedAt: null, n: 1 },
      { kind: 'ops-alert', clearedAt: null, n: 2 },
      { kind: 'read-path-stale', clearedAt: '2026-11-20T00:00:00Z', n: 3 },
      { kind: 'attribution-gap', clearedAt: '2026-11-21T00:00:00Z', n: 4 },
      { kind: 'joiner-selection-cap', clearedAt: null, n: 5 },
    ]
    const p = partitionHealthAlerts(rows)
    expect(p.devices.map((r) => r.n)).toEqual([1])
    expect(p.service.map((r) => r.n)).toEqual([2, 5])
    expect(p.resolved.map((r) => r.n)).toEqual([3, 4])
    expect(isDeviceAlert(rows[0]!)).toBe(true)
    expect(isDeviceAlert(rows[1]!)).toBe(false)
  })

  it('nothing in, nothing out', () => {
    expect(partitionHealthAlerts([])).toEqual({ devices: [], service: [], resolved: [] })
  })
})
