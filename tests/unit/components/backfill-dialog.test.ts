// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import BackfillDialog from '../../../app/components/admin/BackfillDialog.vue'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-22T10:00:00Z'))
})
afterEach(() => vi.useRealTimers())

const open = (provider: 'github' | 'anthropic') =>
  mount(BackfillDialog, {
    props: { target: { targetKind: provider === 'github' ? 'enterprise' : 'org', targetId: 'x', provider, displayName: 'Acme', externalRef: 'acme' } },
  })
const field = '[data-testid="bf-start-date"]'
const disabled = (w: ReturnType<typeof open>) => w.find('[data-testid="bf-submit"]').attributes('disabled') !== undefined

describe('the backfill dialog', () => {
  it('GitHub ends at the last finished UTC day and says today is left to the daily sync', async () => {
    const w = open('github')
    expect(w.find(field).attributes('max')).toBe('2026-12-21')
    expect(w.text()).toContain('to yesterday (UTC)')
    expect(w.text()).toContain('Today is left to the daily sync')
    await w.find(field).setValue('2026-12-22')
    expect(disabled(w)).toBe(true)
    await w.find(field).setValue('2026-12-21')
    expect(disabled(w)).toBe(false)
  })

  it('Anthropic still runs to today', async () => {
    const w = open('anthropic')
    expect(w.find(field).attributes('max')).toBe('2026-12-22')
    expect(w.text()).not.toContain('daily sync')
    await w.find(field).setValue('2026-12-22')
    expect(disabled(w)).toBe(false)
  })
})
