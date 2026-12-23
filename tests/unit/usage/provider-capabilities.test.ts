import { describe, it, expect } from 'vitest'
import {
  INGEST_ONLY_TOOLS, PROVIDER_CAPABILITIES, PROVIDER_DAY_GRAIN_TOOLS, SOURCE_KEYS, isChargeableIn, providerFeedName, sourcesOfTool, toolsOfFamily,
} from '../../../shared/usage/provider-capabilities'
import { INGEST_ONLY_USAGE_TOOLS, mapProductToTool } from '../../../shared/usage/surface'
import { GITHUB_USAGE_TOOLS } from '../../../shared/usage/github-surface'

describe('provider capability table', () => {
  it('has one entry per source, keyed by its own key', () => {
    expect(SOURCE_KEYS.sort()).toEqual([
      'claude-code', 'claude-other', 'codex', 'copilot-code-review', 'copilot-coding-agent', 'copilot-interactive', 'm365-copilot',
    ])
    for (const k of SOURCE_KEYS) expect(PROVIDER_CAPABILITIES[k].key).toBe(k)
  })

  it('generates the tool lists the views carry from the table', () => {
    expect([...INGEST_ONLY_TOOLS].sort()).toEqual([...INGEST_ONLY_USAGE_TOOLS].sort())
    expect([...PROVIDER_DAY_GRAIN_TOOLS].sort()).toEqual(['copilot-agent', 'copilot-cli', 'm365-copilot'])
    expect(toolsOfFamily('copilot').sort()).toEqual([...GITHUB_USAGE_TOOLS].sort())
  })

  it('counts a Claude surface nobody has listed yet as Claude, and Codex not', () => {
    const claude = toolsOfFamily('claude')
    for (const product of ['claude_code', 'chat', 'cowork', 'a_surface_added_later', null]) expect(claude).toContain(mapProductToTool(product))
    expect(claude).not.toContain('codex')
  })

  it('names every source a shared tool can be, and the exact one given its surface', () => {
    expect(sourcesOfTool('copilot-cli').sort()).toEqual(['copilot-code-review', 'copilot-interactive'])
    expect(sourcesOfTool('copilot-cli', 'code-review')).toEqual(['copilot-code-review'])
    expect(sourcesOfTool('copilot-cli', 'interactive')).toEqual(['copilot-interactive'])
    expect(sourcesOfTool('claude-code')).toEqual(['claude-code'])
    expect(sourcesOfTool('nope')).toEqual([])
  })

  it('states what a source can report as conditions, not as a flat fact', () => {
    for (const k of ['copilot-interactive', 'copilot-code-review', 'copilot-coding-agent'] as const) {
      expect(PROVIDER_CAPABILITIES[k].modelMoney).toBe('when-billed')
      expect(PROVIDER_CAPABILITIES[k].chargeable).toBe('per-org-mode')
    }
    expect(PROVIDER_CAPABILITIES['copilot-code-review'].defaultActivity).toBe('review')
    expect(PROVIDER_CAPABILITIES['copilot-code-review'].taggable).toBe(false)
  })

  it('chargeable follows the org mode only where the table says so', () => {
    expect(isChargeableIn('copilot-code-review', 'chargeback')).toBe(true)
    expect(isChargeableIn('copilot-code-review', 'pool-utilisation')).toBe(false)
    expect(isChargeableIn('copilot-code-review', null)).toBe(false)
    expect(isChargeableIn('claude-code', null)).toBe(true)
    expect(isChargeableIn('m365-copilot', 'chargeback')).toBe(false)
  })
})

describe('providerFeedName', () => {
  it('names a provider by its tool, says when only part of its figures waits for it, and names nothing it does not know', () => {
    expect(providerFeedName('github')).toEqual({ name: 'GitHub Copilot' })
    expect(providerFeedName('anthropic')).toEqual({ name: 'Claude', part: true })
    expect(providerFeedName('nobody')).toBeNull()
  })
})
