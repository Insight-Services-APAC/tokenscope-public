// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import WorkerControlRow, { type WorkerControlRowData, type WorkerDutyCycleSummary } from '../../../app/components/admin/WorkerControlRow.vue'

const STUBS = {
  UiBadge: { props: ['kind'], template: '<span :data-kind="kind"><slot /></span>' },
  UiButton: {
    props: ['kind', 'size', 'disabled'],
    emits: ['click'],
    template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
}

function row(over: Partial<WorkerControlRowData> = {}): WorkerControlRowData {
  return {
    name: 'budget-alert',
    scheduled: true,
    unscheduledReason: null,
    recommendedCron: '0 * * * *',
    enabled: true,
    reason: null,
    ...over,
  }
}

const mountRow = (worker: WorkerControlRowData, busy = false, summary: WorkerDutyCycleSummary | null = null) =>
  mount(WorkerControlRow, { props: { worker, busy, summary }, global: { stubs: STUBS } })

describe('WorkerControlRow', () => {
  it('a SCHEDULED worker shows its plain name, what it does, the schedule in words and an On/Off state', () => {
    const w = mountRow(row())
    expect(w.find('[data-testid="worker-cron"]').text()).toBe('Every hour')
    expect(w.find('[data-testid="worker-state-badge"]').text()).toBe('On')
    expect(w.find('[data-testid="worker-unscheduled-badge"]').exists()).toBe(false)
  })

  it('an UNSCHEDULED worker shows NO cron — it has no job to run on', () => {
    const w = mountRow(row({ name: 'archive-ledger', scheduled: false, recommendedCron: null, unscheduledReason: 'Off. Old usage records are not archived; this is not available yet.' }))
    expect(w.find('[data-testid="worker-cron"]').exists()).toBe(false)
    expect(w.text()).toContain('Off. Old usage records are not archived; this is not available yet.')
    expect(w.text()).not.toContain('No cron job')
  })

  it('an UNSCHEDULED worker offers NO toggle and claims no On/Off state', () => {
    const w = mountRow(row({ scheduled: false, recommendedCron: null, unscheduledReason: 'x' }))
    expect(w.find('[data-testid="worker-toggle-button"]').exists()).toBe(false)
    expect(w.find('[data-testid="worker-state-badge"]').exists()).toBe(false)
    expect(w.find('[data-testid="worker-unscheduled-badge"]').text()).toBe('Not scheduled')
  })

  it('a scheduled worker still renders its cron even when DISABLED', () => {
    const w = mountRow(row({ enabled: false, reason: 'false-positive rate unmeasured' }))
    expect(w.find('[data-testid="worker-cron"]').text()).toBe('Every hour')
    expect(w.find('[data-testid="worker-state-badge"]').text()).toBe('Off')
    expect(w.find('[data-testid="worker-toggle-button"]').text()).toBe('Enable')
    expect(w.text()).toContain('false-positive rate unmeasured')
  })

  it("a disabled worker's reason reads as information, not an alert (issue 887)", () => {
    const w = mountRow(row({ enabled: false, reason: 'Off by default.' }))
    const reason = w.get('[data-testid="worker-off-reason"]')
    expect(reason.text()).toBe('Off by default.')
    expect(reason.classes()).toContain('text-carbon-2')
    expect(reason.classes()).not.toContain('text-brand-hunger')
  })

  it('an UNSCHEDULED worker does not surface a stale disabled-reason', () => {
    const w = mountRow(row({
      scheduled: false,
      recommendedCron: null,
      unscheduledReason: 'Off. Old usage records are not archived; this is not available yet.',
      enabled: false,
      reason: 'stale row from before the guard',
    }))
    expect(w.text()).not.toContain('stale row from before the guard')
    expect(w.text()).toContain('Old usage records are not archived; this is not available yet.')
  })

  it('renders no literal "null" when the unscheduled reason is missing', () => {
    const w = mountRow(row({ scheduled: false, recommendedCron: null, unscheduledReason: null }))
    expect(w.text()).not.toContain('null')
    expect(w.text()).toContain('Off. This worker does not run on a schedule.')
  })

  it('renders the 24 h duty-cycle columns: runs, p50 (s), max (s), busy (mm:ss)', () => {
    const w = mountRow(row(), false, { runs: 12, p50Ms: 3400, maxMs: 9000, busyMs: 725_000 })
    expect(w.find('[data-testid="worker-runs-24h"]').text()).toBe('12 runs')
    expect(w.find('[data-testid="worker-p50-24h"]').text()).toBe('typical 3.4s')
    expect(w.find('[data-testid="worker-max-24h"]').text()).toBe('slowest 9.0s')
    expect(w.find('[data-testid="worker-busy-24h"]').text()).toBe('12:05 in total')
  })

  it('renders MAX even when the median looks healthy — the incident case', () => {
    const w = mountRow(row({ name: 'ops-alert' }), false, {
      runs: 95, p50Ms: 1700, maxMs: 5293, busyMs: 200_000,
    })
    expect(w.find('[data-testid="worker-p50-24h"]').text()).toBe('typical 1.7s')
    expect(w.find('[data-testid="worker-max-24h"]').text()).toBe('slowest 5.3s')
  })

  it('NO summary (never completed a run in 24 h) renders no figures, not zeros', () => {
    const w = mountRow(row())
    expect(w.find('[data-testid="worker-runs-24h"]').text()).toBe('No runs')
    expect(w.find('[data-testid="worker-p50-24h"]').text()).toBe('')
    expect(w.find('[data-testid="worker-max-24h"]').text()).toBe('')
    expect(w.find('[data-testid="worker-busy-24h"]').text()).toBe('')
  })

  it('a null p50 (only reaped, duration-less runs) says None for p50 and max but keeps runs', () => {
    const w = mountRow(row(), false, { runs: 1, p50Ms: null, maxMs: null, busyMs: 60_000 })
    expect(w.find('[data-testid="worker-runs-24h"]').text()).toBe('1 run')
    expect(w.find('[data-testid="worker-p50-24h"]').text()).toBe('typical None')
    expect(w.find('[data-testid="worker-max-24h"]').text()).toBe('slowest None')
    expect(w.find('[data-testid="worker-busy-24h"]').text()).toBe('1:00 in total')
  })

  it('offers the recent-runs disclosure on EVERY worker, scheduled or not', () => {
    for (const w of [mountRow(row()), mountRow(row({ scheduled: false, recommendedCron: null, unscheduledReason: 'x' }))]) {
      expect(w.find('[data-testid="worker-runs-toggle"]').exists()).toBe(true)
    }
  })

  it('the runs disclosure emits toggle-runs and reports its state to AT', async () => {
    const w = mountRow(row())
    const btn = w.find('[data-testid="worker-runs-toggle"]')
    expect(btn.attributes('aria-expanded')).toBe('false')
    expect(btn.text()).toBe('Recent runs')
    await btn.trigger('click')
    expect(w.emitted('toggle-runs')).toHaveLength(1)
    await w.setProps({ runsOpen: true })
    expect(w.find('[data-testid="worker-runs-toggle"]').attributes('aria-expanded')).toBe('true')
    expect(w.find('[data-testid="worker-runs-toggle"]').text()).toBe('Hide runs')
  })

  it('the runs slot is mounted ONLY while open — the panel fetches on demand', async () => {
    const w = mount(WorkerControlRow, {
      props: { worker: row(), runsOpen: false },
      slots: { runs: '<div data-testid="panel-stub">runs</div>' },
      global: { stubs: STUBS },
    })
    expect(w.find('[data-testid="panel-stub"]').exists()).toBe(false)
    await w.setProps({ runsOpen: true })
    expect(w.find('[data-testid="panel-stub"]').exists()).toBe(true)
  })

  it('emits toggle on click, and the button is inert while busy', () => {
    const w = mountRow(row())
    w.find('[data-testid="worker-toggle-button"]').trigger('click')
    expect(w.emitted('toggle')).toHaveLength(1)

    const busy = mountRow(row(), true)
    expect(busy.find('[data-testid="worker-toggle-button"]').attributes('disabled')).toBeDefined()
  })
})
