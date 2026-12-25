// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import LensDisclosure from '../../../app/components/me/LensDisclosure.vue'

type ToolGapState = 'declared' | 'material_gap' | 'provider_record_missing' | 'nothing_to_disclose'

const gap = (
  tool: string,
  label: string,
  state: ToolGapState,
  over: { attributed?: string; reported?: string; has_open_review?: boolean } = {},
) => ({
  tool,
  label,
  attributed_usage_usd: over.attributed ?? '6846.35',
  provider_reported_usd: over.reported ?? '1449.70',
  state,
  has_open_review: over.has_open_review ?? false,
})

const declaration = (tool = 'claude-code', label = 'Claude Code') => ({
  tool,
  label,
  subscription_type: 'Claude Max 20',
  monthly_cost_usd: '200.00',
  declared_at: '2026-07-30T09:00:00.000Z',
  usage_mtd_usd: '6800.00',
})

const fmtUsd = (n: number | string | null | undefined) =>
  n == null || n === '' || !Number.isFinite(Number(n))
    ? '—'
    : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const passThrough = (tag: string) => ({ template: `<div data-stub="${tag}"><slot /></div>` })

function mountDisclosure(
  over: Partial<{
    declared_personal: ReturnType<typeof declaration>[]
    tool_gaps: ReturnType<typeof gap>[]
  }> = {},
) {
  return mount(LensDisclosure, {
    props: {
      disclosure: {
        attributed_usage_usd: '6846.35',
        provider_reported_usd: '1449.70',
        chargeable_usd: '6.12',
        declared_personal: [],
        declared_personal_usage_usd: '0.00',
        tool_gaps: [],
        ...over,
      },
    },
    global: {
      mocks: { fmtUsd },
      stubs: {
        NuxtLink: passThrough('link'),
      },
    },
  })
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

describe('a declaration explains only the tool it names', () => {
  it('a declared Claude subscription does not hide an undeclared Copilot gap', () => {
    const w = mountDisclosure({
      declared_personal: [declaration()],
      tool_gaps: [
        gap('claude-code', 'Claude Code', 'declared'),
        gap('copilot-cli', 'Copilot', 'material_gap', { has_open_review: true }),
      ],
    })
    expect(w.find('[data-testid="declared-personal-claude-code"]').text()).toContain('Claude Max 20')
    const undeclared = w.find('[data-testid="undeclared-gap-copilot-cli"]')
    expect(undeclared.exists()).toBe(true)
    expect(norm(undeclared.text())).toContain(
      'Your Copilot usage this month is materially higher than the provider usage records behind it',
    )
    expect(w.find('[data-testid="undeclared-gap-claude-code"]').exists()).toBe(false)
  })

  it('names the tool in the warning, so the reader knows WHICH one is unexplained', () => {
    const w = mountDisclosure({
      declared_personal: [declaration()],
      tool_gaps: [
        gap('claude-code', 'Claude Code', 'declared'),
        gap('copilot-cli', 'Copilot', 'material_gap'),
      ],
    })
    const text = norm(w.find('[data-testid="undeclared-gap-copilot-cli"]').text())
    expect(text).toContain('Your Copilot usage')
    expect(text).not.toContain('Your Claude Code usage')
  })

  it('renders one warning per unexplained tool', () => {
    const w = mountDisclosure({
      tool_gaps: [
        gap('claude-code', 'Claude Code', 'material_gap'),
        gap('copilot-cli', 'Copilot', 'material_gap'),
      ],
    })
    expect(w.findAll('[data-testid^="undeclared-gap-"]')).toHaveLength(2)
  })

  it('says nothing about a tool the detector would not flag', () => {
    const w = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'nothing_to_disclose')],
    })
    expect(w.find('[data-testid="undeclared-gap-claude-code"]').exists()).toBe(false)
    expect(w.find('[data-testid="no-provider-record-claude-code"]').exists()).toBe(false)
    expect(w.find('[data-testid="declared-personal-claude-code"]').exists()).toBe(false)
    expect(w.find('[data-testid="lens-disclosure-lead"]').exists()).toBe(true)
  })
})

describe('the review promise is made only when a review exists', () => {
  it('points at the dashboard when this tool has an OPEN review row', () => {
    const w = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'material_gap', { has_open_review: true })],
    })
    expect(norm(w.find('[data-testid="undeclared-gap-claude-code"]').text())).toContain(
      'open for review on your',
    )
  })

  it('promises no review when the detector has raised none', () => {
    const w = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'material_gap', { has_open_review: false })],
    })
    const text = norm(w.find('[data-testid="undeclared-gap-claude-code"]').text())
    expect(text).toContain('materially higher than the provider usage records')
    expect(text).not.toContain('review')
    expect(norm(w.find('[data-testid="lens-disclosure-declare-cta"]').text())).toContain(
      'declare it on your',
    )
  })

  it('the promise tracks the FLAG, not the gap — same gap, two outcomes', () => {
    const raised = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'material_gap', { has_open_review: true })],
    })
    const unraised = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'material_gap', { has_open_review: false })],
    })
    expect(norm(raised.text())).not.toBe(norm(unraised.text()))
    expect(norm(raised.text()).includes('open for review')).toBe(true)
    expect(norm(unraised.text()).includes('open for review')).toBe(false)
  })
})

describe('a month with no provider record says so (decision 5a)', () => {
  it('states the absence of the record rather than an over-emission story', () => {
    const w = mountDisclosure({
      tool_gaps: [
        gap('claude-code', 'Claude Code', 'provider_record_missing', {
          attributed: '10000.00',
          reported: '0.00',
        }),
      ],
    })
    const text = norm(w.find('[data-testid="no-provider-record-claude-code"]').text())
    expect(text).toContain('No provider usage record has arrived for Claude Code this month')
    expect(text).toContain('nothing to reconcile against yet')
    expect(w.find('[data-testid="undeclared-gap-claude-code"]').exists()).toBe(false)
    expect(norm(w.text())).not.toContain('open for review')
  })

  it('renders alongside a declaration on a DIFFERENT tool', () => {
    const w = mountDisclosure({
      declared_personal: [declaration()],
      tool_gaps: [
        gap('claude-code', 'Claude Code', 'declared'),
        gap('copilot-cli', 'Copilot', 'provider_record_missing', { reported: '0.00' }),
      ],
    })
    expect(w.find('[data-testid="declared-personal-claude-code"]').exists()).toBe(true)
    expect(w.find('[data-testid="no-provider-record-copilot-cli"]').exists()).toBe(true)
  })
})

describe('decision 6 — the disclosure never hedges the figure it explains', () => {
  it('carries no notional/provisional language in any branch', () => {
    const w = mountDisclosure({
      declared_personal: [declaration()],
      tool_gaps: [
        gap('claude-code', 'Claude Code', 'declared'),
        gap('copilot-cli', 'Copilot', 'material_gap', { has_open_review: true }),
      ],
    })
    const missing = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'provider_record_missing', { reported: '0.00' })],
    })
    const text = `${norm(w.text())} ${norm(missing.text())}`.toLowerCase()
    expect(text).toContain('no provider usage record has arrived')
    for (const hedge of ['notional', 'not real spend', 'hypothetical', 'does not count']) {
      expect(text).not.toContain(hedge)
    }
  })
})

describe('the disclosure never instructs a reader to do something the product refuses', () => {
  it('a Copilot-only gap gets the sentence and NO declare instruction', () => {
    const w = mountDisclosure({
      tool_gaps: [gap('copilot-cli', 'Copilot', 'material_gap')],
    })
    const undeclared = norm(w.find('[data-testid="undeclared-gap-copilot-cli"]').text())
    expect(undeclared).toContain('Your Copilot usage this month is materially higher')
    expect(undeclared).not.toContain('no personal subscription declared')
    expect(w.find('[data-testid="lens-disclosure-declare-cta"]').exists()).toBe(false)
  })

  it('the same gap on a Claude tool DOES get both — the gate is the tool, not the state', () => {
    const w = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'material_gap')],
    })
    expect(norm(w.find('[data-testid="undeclared-gap-claude-code"]').text())).toContain(
      'no personal subscription declared for Claude Code',
    )
    expect(w.find('[data-testid="lens-disclosure-declare-cta"]').exists()).toBe(true)
  })

  it('a mixed month keeps the instruction, because one of the tools can carry it', () => {
    const w = mountDisclosure({
      tool_gaps: [
        gap('copilot-cli', 'Copilot', 'material_gap'),
        gap('claude-code', 'Claude Code', 'provider_record_missing', { reported: '0.00' }),
      ],
    })
    expect(w.find('[data-testid="lens-disclosure-declare-cta"]').exists()).toBe(true)
    expect(norm(w.find('[data-testid="undeclared-gap-copilot-cli"]').text())).not.toContain(
      'no personal subscription declared',
    )
  })

  it('promises SOME of the days, not all of them', () => {
    const w = mountDisclosure({
      tool_gaps: [gap('claude-code', 'Claude Code', 'material_gap', { has_open_review: true })],
    })
    expect(norm(w.find('[data-testid="undeclared-gap-claude-code"]').text())).toContain(
      'Some of the days behind it are open for review',
    )
  })
})

describe('a charge OpenAI gave no price for', () => {
  const line = (over: Record<string, unknown>) =>
    mount(LensDisclosure, {
      props: {
        variant: 'line',
        disclosure: {
          attributed_usage_usd: '40.00', provider_reported_usd: '0.00', chargeable_usd: '12.00', declared_personal: [], declared_personal_usage_usd: '0.00', tool_gaps: [],
          cost_centre: 'Example unit', billing_states: [], ...over,
        } as never,
      },
      global: { mocks: { fmtUsd }, stubs: { NuxtLink: passThrough('link') } },
    })

  it('says at least, or an unknown amount, and never that none of it reaches the unit', () => {
    const words = (over: Record<string, unknown>) => norm(line(over).get('[data-testid="chargeable-line"]').text())
    expect(words({})).toBe('$12.00 of this month reaches Example unit')
    expect(words({ charge_incomplete: true })).toBe('At least $12.00 of this month reaches Example unit')
    expect(words({ chargeable_usd: null, charge_incomplete: true })).toBe('An unknown amount of this month reaches Example unit')
  })

  it('names OpenAI as the one that bills Codex', async () => {
    const w = line({ charge_incomplete: true, billing_states: [{ tool: 'codex', label: 'OpenAI Codex', state: 'charged', usd: null, charge_incomplete: true, subscription_type: null }] })
    await w.get('[data-testid="chargeable-info-toggle"]').trigger('click')
    expect(w.get('[data-testid="billing-state-charged-codex"]').text()).toBe('Unknown')
    expect(norm(w.get('[data-testid="chargeable-breakdown"]').text())).toContain('priced by OpenAI and charged to Example unit')
  })
})

describe('a declared personal subscription is disclosed, not alarmed', () => {
  it('names the tool, the plan, the price, the usage behind it and where to manage it', () => {
    const w = mountDisclosure({ declared_personal: [declaration()], tool_gaps: [gap('claude-code', 'Claude Code', 'declared')] })
    const line = norm(w.get('[data-testid="declared-personal-claude-code"]').text())
    for (const part of ['Claude Code', 'Claude Max 20', '$200.00', '6,800.00', 'does not by itself change what is charged back']) expect(line).toContain(part)
    expect(w.get('[data-testid="lens-disclosure-lead"]').text()).toContain('Chargeback follows the provider bill')
    expect(w.get('[data-testid="lens-disclosure-manage-cta"]').text()).toContain('account page')
  })
})
