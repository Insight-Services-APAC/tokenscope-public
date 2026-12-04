import { describe, it, expect } from 'vitest'
import { buildLaneRegistry, type ProviderSurfaceAdapter } from '../../../shared/usage/lanes'
import { claudeSurfaceAdapter, NON_CODE_CLAUDE_TOOLS } from '../../../shared/usage/surface'
import {
  githubSurfaceAdapter,
  GITHUB_LANES,
  GITHUB_USAGE_TOOLS,
  GITHUB_FIREWALL_EXCLUSIONS,
} from '../../../shared/usage/github-surface'
import { toolToVendor, VENDOR_LANES, VENDOR_LABELS } from '../../../shared/usage/vendor'
import { microsoftSurfaceAdapter, M365_COPILOT_TOOL, m365IncompleteNote, m365IncompleteNoteOf } from '../../../shared/usage/microsoft-surface'

describe('buildLaneRegistry composition', () => {
  const a: ProviderSurfaceAdapter = {
    provider: 'alpha',
    lanes: [
      { id: 'a1', label: 'A one', tools: ['tool-a1'] },
      { id: 'a2', label: 'A two', tools: ['tool-a2', 'tool-a2-alias'] },
    ],
  }
  const b: ProviderSurfaceAdapter = {
    provider: 'beta',
    lanes: [{ id: 'b1', label: 'B one', tools: ['tool-b1'] }],
  }

  it('preserves adapter list order, then per-adapter lane declaration order', () => {
    expect(buildLaneRegistry([a, b]).laneIds).toEqual(['a1', 'a2', 'b1'])
    expect(buildLaneRegistry([b, a]).laneIds).toEqual(['b1', 'a1', 'a2'])
  })

  it('collects labels and tool→lane resolution across adapters', () => {
    const reg = buildLaneRegistry([a, b])
    expect(reg.labels).toEqual({ a1: 'A one', a2: 'A two', b1: 'B one' })
    expect(reg.toolToLane).toEqual({
      'tool-a1': 'a1',
      'tool-a2': 'a2',
      'tool-a2-alias': 'a2',
      'tool-b1': 'b1',
    })
    expect(reg.lanedTools).toEqual(['tool-a1', 'tool-a2', 'tool-a2-alias', 'tool-b1'])
  })

  it('THROWS when two adapters declare the same lane id', () => {
    const clash: ProviderSurfaceAdapter = {
      provider: 'gamma',
      lanes: [{ id: 'a1', label: 'impostor', tools: [] }],
    }
    expect(() => buildLaneRegistry([a, clash])).toThrowError(/lane id 'a1'.*'alpha'.*'gamma'/)
  })

  it('THROWS when a tool is claimed by two lanes — across providers', () => {
    const clash: ProviderSurfaceAdapter = {
      provider: 'gamma',
      lanes: [{ id: 'g1', label: 'G one', tools: ['tool-a2'] }],
    }
    expect(() => buildLaneRegistry([a, clash])).toThrowError(/tool 'tool-a2'.*'a2'.*'g1'/)
  })

  it('THROWS when a tool is claimed by two lanes — within one adapter', () => {
    const selfClash: ProviderSurfaceAdapter = {
      provider: 'gamma',
      lanes: [
        { id: 'g1', label: 'G one', tools: ['dup'] },
        { id: 'g2', label: 'G two', tools: ['dup'] },
      ],
    }
    expect(() => buildLaneRegistry([selfClash])).toThrowError(/tool 'dup'/)
  })

  it('registry errors carry a stable .code', () => {
    const clash: ProviderSurfaceAdapter = {
      provider: 'gamma',
      lanes: [{ id: 'a1', label: 'impostor', tools: [] }],
    }
    try {
      buildLaneRegistry([a, clash])
      expect.unreachable('must throw')
    } catch (err) {
      expect((err as Error & { code?: string }).code).toBe('LANE_REGISTRY_INVALID')
    }
  })
})

describe('the real adapters', () => {
  it('no tool is claimed twice across the shipped providers (registry invariant holds)', () => {
    const reg = buildLaneRegistry([claudeSurfaceAdapter, githubSurfaceAdapter, microsoftSurfaceAdapter])
    expect(reg.lanedTools).toHaveLength(new Set(reg.lanedTools).size)
  })

  it("claude adapter: 'claude' lane wraps claude-code; each non-Code surface is its own lane", () => {
    expect(claudeSurfaceAdapter.provider).toBe('anthropic')
    expect(claudeSurfaceAdapter.lanes[0]).toEqual({ id: 'claude', label: 'Claude Code', tools: ['claude-code'] })
    expect(claudeSurfaceAdapter.lanes.slice(1).map((l) => l.id)).toEqual([...NON_CODE_CLAUDE_TOOLS])
    for (const lane of claudeSurfaceAdapter.lanes.slice(1)) expect(lane.tools).toEqual([lane.id])
  })

  it("github adapter: the 'copilot' + 'copilot-agent' usage lanes own their tools; the three §B chargeback lanes are billing-fed (no tools)", () => {
    expect(githubSurfaceAdapter.provider).toBe('github')
    expect(githubSurfaceAdapter.lanes).toEqual([
      { id: 'copilot', label: 'Copilot', tools: ['copilot-cli', 'copilot-app'] },
      { id: 'copilot-agent', label: 'Copilot Coding Agent', tools: ['copilot-agent'] },
      { id: 'copilot-license', label: 'Copilot License', tools: [] },
      { id: 'copilot-usage', label: 'Copilot Usage', tools: [] },
      { id: 'copilot-unclassified', label: 'Copilot (unclassified)', tools: [] },
    ])
  })

  it("microsoft adapter: one 'microsoft' usage lane owning the m365-copilot tool; never a chargeback lane", () => {
    expect(microsoftSurfaceAdapter.provider).toBe('microsoft')
    expect(microsoftSurfaceAdapter.lanes).toEqual([
      { id: 'microsoft', label: 'Microsoft 365 Copilot', tools: ['m365-copilot'] },
    ])
    expect(M365_COPILOT_TOOL).toBe('m365-copilot')
    expect(toolToVendor('m365-copilot')).toBe('microsoft')
  })

  it('m365IncompleteNoteOf names the unpriced months of every read once, in order', () => {
    expect(m365IncompleteNoteOf(['2026-01'], ['2026-11', '2026-01'])).toBe('dollars incomplete: no credit price for 2026-01, 2026-11')
    expect(m365IncompleteNoteOf(null, ['2026-11'])).toBe('dollars incomplete: no credit price for 2026-11')
    expect(m365IncompleteNoteOf(undefined, [])).toBeNull()
  })
  it('m365IncompleteNote names the unpriced months, and is null when there are none', () => {
    expect(m365IncompleteNote(['2026-10', '2026-11'])).toBe('dollars incomplete: no credit price for 2026-10, 2026-11')
    expect(m365IncompleteNote([])).toBeNull()
    expect(m365IncompleteNote(undefined)).toBeNull()
  })

  it('GITHUB_FIREWALL_EXCLUSIONS = every lane id ∪ every §A usage tool, deduped — the ONE §B Anthropic-arm exclusion set (r1 finding 1)', () => {
    expect(GITHUB_FIREWALL_EXCLUSIONS).toEqual([
      'copilot',
      'copilot-agent',
      'copilot-license',
      'copilot-usage',
      'copilot-unclassified',
      'copilot-cli',
      'copilot-app',
    ])
    const set = new Set(GITHUB_FIREWALL_EXCLUSIONS)
    expect(set.size).toBe(GITHUB_FIREWALL_EXCLUSIONS.length)
    for (const id of [...GITHUB_LANES, ...GITHUB_USAGE_TOOLS]) expect(set.has(id)).toBe(true)
    expect(set.size).toBe(new Set([...GITHUB_LANES, ...GITHUB_USAGE_TOOLS]).size)
  })
})

describe('lane-surface guard — #142 values + the three §B chargeback lanes + the D4 copilot-agent usage lane', () => {
  it('VENDOR_LANES: the exact canonical array, in order', () => {
    expect(VENDOR_LANES).toEqual([
      'claude',
      'claude-ai',
      'claude-cowork',
      'claude-office',
      'claude-chrome',
      'claude-design',
      'claude-slack',
      'claude-other',
      'copilot',
      'copilot-agent',
      'copilot-license',
      'copilot-usage',
      'copilot-unclassified',
      'microsoft',
      'other',
    ])
  })

  it('VENDOR_LABELS: the exact canonical labels', () => {
    expect(VENDOR_LABELS).toEqual({
      claude: 'Claude Code',
      'claude-ai': 'Claude Chat',
      'claude-cowork': 'Claude Cowork',
      'claude-office': 'Claude Office Agents',
      'claude-chrome': 'Claude in Chrome',
      'claude-design': 'Claude Design',
      'claude-slack': 'Claude in Slack',
      'claude-other': 'Claude (other)',
      copilot: 'Copilot',
      'copilot-agent': 'Copilot Coding Agent',
      'copilot-license': 'Copilot License',
      'copilot-usage': 'Copilot Usage',
      'copilot-unclassified': 'Copilot (unclassified)',
      microsoft: 'Microsoft 365 Copilot',
      other: 'Other',
    })
  })

  it('toolToVendor: the exact pre-refactor mapping, incl. the catch-all', () => {
    expect(toolToVendor('claude-code')).toBe('claude')
    expect(toolToVendor('copilot-cli')).toBe('copilot')
    expect(toolToVendor('copilot-agent')).toBe('copilot-agent')
    expect(toolToVendor('claude-ai')).toBe('claude-ai')
    expect(toolToVendor('claude-cowork')).toBe('claude-cowork')
    expect(toolToVendor('claude-office')).toBe('claude-office')
    expect(toolToVendor('claude-chrome')).toBe('claude-chrome')
    expect(toolToVendor('claude-design')).toBe('claude-design')
    expect(toolToVendor('claude-slack')).toBe('claude-slack')
    expect(toolToVendor('claude-other')).toBe('claude-other')
    expect(toolToVendor('some-future-tool')).toBe('other')
    expect(toolToVendor('')).toBe('other')
    expect(toolToVendor(null)).toBe('other')
  })
})
