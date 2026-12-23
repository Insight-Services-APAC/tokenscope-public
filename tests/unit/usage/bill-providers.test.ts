// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { providerOfBilledTool } from '../../../server/billed/billed-classes'
import { BILL_PROVIDERS, BILL_PROVIDER_KEYS, billProviderOfProduct } from '../../../shared/usage/provider-capabilities'
import { GITHUB_ALL_CHARGEBACK_LANES } from '../../../shared/usage/github-surface'
import { M365_COPILOT_TOOL } from '../../../shared/usage/microsoft-surface'
import { CLAUDE_CODE_TOOL, NON_CODE_CLAUDE_TOOLS } from '../../../shared/usage/surface'

describe('which provider sends a billed product', () => {
  it('names every billed product of each provider', () => {
    for (const tool of [CLAUDE_CODE_TOOL, ...NON_CODE_CLAUDE_TOOLS]) expect(billProviderOfProduct(tool)).toBe('anthropic')
    for (const tool of GITHUB_ALL_CHARGEBACK_LANES) expect(billProviderOfProduct(tool)).toBe('github')
    expect(billProviderOfProduct(M365_COPILOT_TOOL)).toBe('microsoft')
  })

  it('lists no product under two providers', () => {
    const all = BILL_PROVIDER_KEYS.flatMap((p) => BILL_PROVIDERS[p].products)
    expect(new Set(all).size).toBe(all.length)
  })

  it('names no provider for a product none lists', () => {
    for (const tool of ['mystery-tool', 'other', '']) expect(billProviderOfProduct(tool)).toBeNull()
  })

  it('keeps an unlisted billed row in the per-person Anthropic bill', () => {
    expect(providerOfBilledTool('other')).toBe('anthropic')
    expect(providerOfBilledTool(GITHUB_ALL_CHARGEBACK_LANES[0]!)).toBe('github')
    expect(providerOfBilledTool(M365_COPILOT_TOOL)).toBe('microsoft')
  })
})
