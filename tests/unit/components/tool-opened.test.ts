// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ToolOpened from '../../../app/components/usage/ToolOpened.vue'

type Details = Record<string, unknown>

const claudeDetail = (over: Record<string, unknown> = {}) => ({
  tool: 'claude', usd: '309.54', active_days: 6, sessions: 38, median_usd: 2.1,
  models: [
    { key: 'claude-opus-5', label: 'Opus 5', usd: '261.14', gap_reason: null },
    { key: '__null_model:provider-day-grain', label: 'Copilot day-grain money', usd: '48.40', gap_reason: 'provider-day-grain' },
  ],
  days: [
    { day: '2026-07-14', usd: '100.00', partial: true, sessions: 2, projects: ['Acme Platform'] },
    { day: '2026-07-13', usd: '200.00', sessions: 1, projects: [] },
    { day: '2026-07-10', usd: '4.00' },
    { day: '2026-07-09', usd: '3.00', sessions: 1, projects: ['Acme Platform', 'Harbour'] },
    { day: '2026-07-08', usd: '2.50' },
    { day: '2026-07-07', usd: '0.04' },
  ],
  claude: {
    sessions: 38, active_days: 9, web_searches: 214,
    surfaces: [
      { tool: 'claude-code', usd: '300.00' },
      { tool: 'claude-ai', usd: '74.31' },
    ],
  },
  context_residency: {
    window: { from: '2026-07-01', to: '2026-07-31' },
    segments: [
      { band: '0-200k', costUsd: 246.6 },
      { band: '200k+', costUsd: 157.71 },
    ],
    remainder: { costUsd: 4, reason: 'before-collection', label: 'not banded — before collection began' },
    totalUsd: 408.31,
  },
  ...over,
})

const copilotDetail = (over: Record<string, unknown> = {}) => ({
  tool: 'github-copilot', usd: '0.00', active_days: 0, sessions: null, median_usd: null, models: [], days: [],
  copilot: {
    interactions: 214, locKept: 1900, locSuggested: 4600, locDeleted: null,
    locSuggestedToDelete: null, keptPct: 41.3, generationActivity: 88, acceptanceActivity: 70,
    languages: [
      { language: 'TypeScript', sharePct: 52 },
      { language: 'Python', sharePct: 31 },
      { language: 'Go', sharePct: 17 },
    ],
    models: [{ model: 'gpt-5', sharePct: 100 }],
    harnesses: [
      { harness: 'Copilot CLI', sharePct: 75 },
      { harness: 'Copilot App', sharePct: 25 },
    ],
    ideActivityExcluded: true,
    ...over,
  },
})

const passThrough = (tag: string) => ({ template: `<div data-stub="${tag}"><slot /></div>` })

async function mountTool(tool: 'claude' | 'github-copilot', details: Details = {}) {
  const detailOf: Details = { claude: claudeDetail(), 'github-copilot': copilotDetail(), ...details }
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(detailOf[tool]), error: ref(null), status: ref('success'), refresh: async () => {} }))
  const w = mount(ToolOpened, {
    props: { tool, label: tool === 'claude' ? 'Claude' : 'GitHub Copilot', month: '2026-07' },
    global: { stubs: { UiEyebrow: passThrough('eyebrow'), UiCard: passThrough('card'), UiBadge: passThrough('badge'), UiFetchErrorBanner: true, NuxtLink: passThrough('link'), InfoDot: true, UsageModelBadge: true } },
  })
  await flushPromises()
  return w
}

afterEach(() => vi.unstubAllGlobals())

describe('An opened tool: its models and days', () => {
  it('each tool row lists its own models, a remainder keeping the reason it has', async () => {
    const w = await mountTool('claude')
    const models = w.get('[data-testid="tool-models"]')
    expect(models.findAll('li')).toHaveLength(2)
    expect(models.text()).toContain('Opus 5')
    expect(models.text()).toContain('$261.14')
    expect(models.text()).toContain('Copilot day-grain money')
    expect(models.text()).toContain("TokenScope has only the day's total for this money.")
  })

  it('each tool row lists its days newest first, today marked as not settled, and its sessions', async () => {
    const row = await mountTool('claude')
    const days = () => row.findAll('[data-testid="tool-day-list"] li').map((l) => l.text().replace(/\s+/g, ' '))
    expect(days()).toEqual([
      '14 Jul (not settled) · 2 sessions · Acme Platform$100.00',
      '13 Jul · 1 session$200.00',
      '10 Jul$4.00',
      '9 Jul · 1 session · Acme Platform, Harbour$3.00',
      '2 earlier days$2.54',
    ])
    await row.get('[data-testid="tool-earlier-days"]').trigger('click')
    expect(days().slice(3)).toEqual(['9 Jul · 1 session · Acme Platform, Harbour$3.00', '8 Jul$2.50', '7 Jul$0.04'])
    expect(row.get('[data-testid="tool-sessions"]').text()).toBe('38 sessions. Half cost about $2.10 or less.')
  })
})

describe('An opened tool: what each provider measures', () => {
  it('each provider speaks its OWN vocabulary — no fake symmetry', async () => {
    const w = await mountTool('claude')
    const claude = w.find('[data-testid="engagement-claude"]')
    expect(claude.text()).toContain('38 sessions')
    expect(claude.text()).toContain('214 web searches')
    expect(claude.text().toLowerCase()).not.toContain('lines')

    const c = await mountTool('github-copilot')
    const copilot = c.find('[data-testid="engagement-copilot"]')
    expect(copilot.text()).toContain('214 interactions')
    expect(copilot.text()).toContain('1.9k lines kept')
    expect(copilot.text()).toContain('4.6k suggested')
    expect(copilot.text().toLowerCase()).not.toContain('session')
    expect(copilot.find('[data-testid="engagement-copilot-deleted"]').exists()).toBe(false)
  })

  it('the harness bar splits CLI vs App, names its basis, and never says "session"', async () => {
    const w = await mountTool('github-copilot')
    const copilot = w.find('[data-testid="engagement-copilot"]')
    expect(copilot.find('[data-testid="engagement-copilot-harness-bar"]').exists()).toBe(true)
    const legend = copilot.find('[data-testid="engagement-copilot-harness-legend"]')
    expect(legend.text()).toContain('Copilot CLI 75%')
    expect(legend.text()).toContain('Copilot App 25%')
    expect(copilot.text()).toContain('by requests')
    expect(copilot.text().toLowerCase()).not.toContain('session')
  })

  it('the IDE note stands alone when there is no harness bar — the COMMON case', async () => {
    const w = await mountTool('github-copilot', { 'github-copilot': copilotDetail({
          interactions: null, locKept: null, locSuggested: null, keptPct: null, generationActivity: null,
          acceptanceActivity: null, languages: null, models: null, harnesses: null,
        }),
      },
    )
    const copilot = w.find('[data-testid="engagement-copilot"]')
    expect(copilot.find('[data-testid="engagement-copilot-harness-bar"]').exists()).toBe(false)
    expect(copilot.find('[data-testid="engagement-copilot-harness-ide-note"]').text()).toContain(
      'different measure',
    )
    expect(copilot.find('[data-testid="engagement-copilot-nodetail"]').exists()).toBe(false)
  })

  it('a single harness renders at 100% with no note when no IDE activity exists', async () => {
    const w = await mountTool('github-copilot', { 'github-copilot': copilotDetail({
          interactions: 5, locKept: null, locSuggested: null, keptPct: null, generationActivity: null,
          acceptanceActivity: null, languages: null, models: null,
          harnesses: [{ harness: 'Copilot App', sharePct: 100 }], ideActivityExcluded: false,
        }),
      },
    )
    const copilot = w.find('[data-testid="engagement-copilot"]')
    expect(copilot.find('[data-testid="engagement-copilot-harness-legend"]').text()).toContain(
      'Copilot App 100%',
    )
    expect(copilot.find('[data-testid="engagement-copilot-harness-ide-note"]').exists()).toBe(false)
  })
})

describe('An opened tool: context residency and sessions', () => {
  it('residency renders bands + the reason-typed remainder footer', async () => {
    const w = await mountTool('claude')
    const card = w.find('[data-testid="context-residency-card"]')
    expect(card.find('[data-testid="residency-band-0-200k"]').text()).toContain('$246.60')
    expect(card.find('[data-testid="residency-band-200k+"]').text()).toContain('$157.71')
    expect(card.find('[data-testid="residency-remainder"]').text()).toContain(
      'not banded — before collection began',
    )
    expect(card.text()).toContain('the premium band')
  })

  it('a window reaching below the floor shows the note and no bands or total', async () => {
    const note = 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.'
    const w = await mountTool('claude', { claude: claudeDetail({ context_residency: { window: { from: '2025-01-01', to: '2025-01-31' }, segments: [], remainder: null, totalUsd: null, detailNote: note } }) },
    )
    const card = w.find('[data-testid="context-residency-card"]')
    expect(card.find('[data-testid="residency-empty"]').text()).toContain('kept for 13 months')
    expect(card.find('[data-testid="residency-band-0-200k"]').exists()).toBe(false)
  })

  it('web searches below the floor read not kept, never 0', async () => {
    const note = 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.'
    const w = await mountTool('claude', { claude: claudeDetail({ claude: { sessions: 3, active_days: 2, web_searches: null, web_searches_note: note, surfaces: [] } }) },
    )
    const t = w.find('[data-testid="engagement-claude-lede"]').text()
    expect(t).toContain('web searches not kept')
    expect(t).not.toMatch(/\b0 web search/)
    expect(w.find('[data-testid="engagement-web-searches-note"]').text()).toContain('kept for 13 months')
  })

  it('the web-search note shows even when the range has no sessions', async () => {
    const note = 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.'
    const w = await mountTool('claude', { claude: claudeDetail({ claude: { sessions: 0, active_days: 0, web_searches: null, web_searches_note: note, surfaces: [] } }) },
    )
    expect(w.find('[data-testid="engagement-web-searches-note"]').text()).toContain('kept for 13 months')
  })

  it('sessions with no price give a count and no typical cost', async () => {
    const w = await mountTool('claude', { claude: claudeDetail({ at_least_usd: '309.54' }) })
    expect(w.get('[data-testid="tool-sessions"]').text()).toBe('38 sessions.')
  })

  it('day-1 honesty: a few sessions give a count and no typical cost', async () => {
    const w = await mountTool('claude', { claude: claudeDetail({ sessions: 2, median_usd: 1 }) })
    expect(w.get('[data-testid="tool-sessions"]').text()).toBe('2 sessions.')
  })
})

