// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import QuotaLine from '../../../app/components/usage/QuotaLine.vue'
import ToolBudget from '../../../app/components/usage/ToolBudget.vue'
import type { AiToolClass, MyAiBudgetBody } from '../../../shared/usage/me-ai-budget'

afterEach(() => vi.unstubAllGlobals())

const month = (over: Record<string, unknown> = {}) => ({
  spend_usd: '120.00', tokens: 1, quota_usd: '500.00', base_allowance_usd: '100.00', allocation_usd: '400.00',
  quota_used_usd: '120.00', quota_assigned_usd: '0.00', quota_is_guide: false,
  run_rate: { projected_month_end_usd: '240.00', days_elapsed: 14, days_in_month: 31, method: 'linear-mtd', is_projection: true },
  ...over,
})
const line = (over: Record<string, unknown> = {}, m = '2026-07', unpriced = false) => mount(QuotaLine, { props: { quota: month(over) as never, month: m, unpriced } })
const words = (w: ReturnType<typeof line>) => w.text().replace(/\s+/g, ' ')

describe('QuotaLine', () => {
  it('states one quota for all tools together, what is left, what was used and when it resets', () => {
    const w = line()
    expect(words(w)).toContain('This month: $380.00 left of your $500.00 quota for all tools together ($100.00 allowance + $400.00 your share of project budgets).')
    expect(words(w)).toContain('$120.00 used · Resets 1 Aug (UTC)')
    expect(w.get('[role="progressbar"]').attributes('aria-label')).toBe('Share of your quota used, all tools together')
    expect(w.get('[role="progressbar"]').attributes('aria-valuenow')).toBe('24')
    expect(w.find('[data-testid="my-ai-even-share"]').exists()).toBe(false)
  })

  it('says what it leaves out for assigned projects, and resets into the next year after December', () => {
    expect(words(line({ quota_assigned_usd: '30.00' }))).toContain('$120.00 used, leaving out $30.00 on assigned projects')
    expect(words(line({}, '2026-12'))).toContain('Resets 1 Jan')
  })

  it('over a set quota is red; over a guide is not, and says it is a guide', () => {
    const over = line({ quota_used_usd: '620.00' })
    expect(words(over)).toContain('$120.00 over your $500.00 quota')
    expect(over.find('.text-rag-red').exists()).toBe(true)
    const guide = line({ quota_used_usd: '620.00', quota_is_guide: true })
    expect(guide.find('.text-rag-red').exists()).toBe(false)
    expect(guide.get('[data-testid="my-ai-even-share"]').text()).toContain('A guide, not a limit')
  })

  it.each([['0', 0], ['"0.00"', '0.00'], ['missing', undefined]])('with an allowance of %s, does not mention one', (_n, allowance) => {
    const w = line({ quota_usd: '400.00', base_allowance_usd: allowance })
    expect(words(w)).toContain('together ($400.00 your share of project budgets)')
    expect(w.text()).not.toContain('allowance')
  })

  it('with usage that has no price, never says what is left; over is still over', () => {
    const w = line({}, '2026-07', true)
    expect(words(w)).toContain('This month: at least $120.00 used of your $500.00 quota')
    expect(words(w)).toContain("Some usage has no price yet, so what is left isn't known")
    expect(words(w)).not.toContain('$380.00')
    expect(w.find('[role="progressbar"]').exists()).toBe(false)
    const over = line({ quota_used_usd: '620.00' }, '2026-07', true)
    expect(words(over)).toContain('at least $120.00 over your $500.00 quota')
    expect(words(over)).toContain('At least $620.00 used')
    expect(over.get('[role="progressbar"]').attributes('aria-valuenow')).toBe('100')
  })

  it('is not there with no quota', () => {
    expect(line({ quota_usd: '0.00' }).find('[data-testid="my-ai-quota"]').exists()).toBe(false)
  })
})

function show(tool: AiToolClass, tools: unknown[], balance: unknown = null) {
  vi.stubGlobal('useNuxtData', () => ({ data: ref(balance) }))
  return mount(ToolBudget, { props: { tool, ai: { month: '2026-07', tools } as unknown as MyAiBudgetBody } })
}

describe('ToolBudget', () => {
  it("states GitHub's included allowance for Copilot, and no limit for a tool that has none of its own", () => {
    const copilot = show('github-copilot', [{ tool: 'github-copilot', spend_usd: '30.00', included_usd: '39.00' }])
    expect(copilot.get('[data-testid="my-ai-left-github-copilot"]').text().replace(/\s+/g, ' ')).toBe('$9.00 left of your $39.00 included allowance')
    expect(copilot.text()).toContain('Resets 1 Aug')
    const claude = show('claude', [{ tool: 'claude', spend_usd: '120.00' }])
    expect(claude.get('[data-testid="my-ai-spend-claude"]').text()).toBe('$120.00')
    expect(claude.find('[role="progressbar"]').exists()).toBe(false)
    expect(claude.text()).not.toContain('quota')
  })

  it('never reads an unpriced amount as $0.00', () => {
    const w = show('codex', [{ tool: 'codex', spend_usd: '0.00', unpriced: true }])
    expect(w.get('[data-testid="my-ai-spend-codex"]').text()).toBe('Unknown')
    expect(w.find('[data-testid="my-ai-left-codex"]').exists()).toBe(false)
    expect(show('m365-copilot', [{ tool: 'm365-copilot', spend_usd: '0.00', credits: '120', unpriced: true }]).get('[data-testid="my-ai-spend-m365-copilot"]').text()).toBe('Unknown')
  })

  it('a priced $0.00 is a real $0.00, and part-priced Codex reads "at least"', () => {
    expect(show('codex', [{ tool: 'codex', spend_usd: '0.00', unpriced: false }]).get('[data-testid="my-ai-spend-codex"]').text()).toBe('$0.00')
    expect(show('codex', [{ tool: 'codex', spend_usd: '4.20', unpriced: true }]).get('[data-testid="my-ai-spend-codex"]').text()).toBe('at least $4.20')
  })

  it('states no included allowance for Copilot when the plan has none', () => {
    expect(show('github-copilot', [{ tool: 'github-copilot', spend_usd: '12.00', included_usd: null }]).find('[data-testid="my-ai-left-github-copilot"]').exists()).toBe(false)
  })

  const services = [{ serviceId: 'chat', limit: 50_000, remaining: 16_200, allowed: true }]
  it("lists Microsoft's own limits on the Microsoft 365 row, and on no other", () => {
    const tools = [{ tool: 'm365-copilot', spend_usd: '338.00' }, { tool: 'claude', spend_usd: '1.00' }]
    const w = show('m365-copilot', tools, { state: 'ok', services })
    expect(w.get('[data-testid="my-ai-m365-limits"]').text()).toContain('16,200 credits left of 50,000 credits')
    expect(show('claude', tools, { state: 'ok', services }).find('[data-testid="my-ai-m365-limits"]').exists()).toBe(false)
  })

  it('keeps the spend when the Microsoft limit cannot be read', () => {
    const w = show('m365-copilot', [{ tool: 'm365-copilot', spend_usd: '338.00' }], { state: 'denied', services })
    expect(w.get('[data-testid="my-ai-spend-m365-copilot"]').text()).toBe('$338.00')
    expect(w.find('[data-testid="my-ai-m365-limits"]').exists()).toBe(false)
  })
})
