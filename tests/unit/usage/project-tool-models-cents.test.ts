import { describe, expect, it } from 'vitest'
import { toolModelsOf } from '../../../server/usage/me-usage-spend'
import type { SpendByToolResult, SpendTool } from '../../../server/usage/spend'

const part = (key: string, usd: number, unpriced = false) => ({
  key, label: key, dims: { model: key }, usd, tokens: 1, interactions: 0, measured: true, unpricedTokens: 0, unpricedRecords: 0, gaps: [], sources: [], credits: 0, unpricedCredits: 0, unpriced,
})
const tool = (name: string, usd: number, unpriced = false) => ({ ...part(name, usd, unpriced), tool: name, names: [name], models: [part(`${name}-model`, usd, unpriced)], days: [] }) as unknown as SpendTool
const read = (rows: SpendTool[]) => ({ rows, totalUsd: rows.reduce((n, r) => n + r.usd, 0), days: [], models: [], series: [] }) as unknown as SpendByToolResult

describe('the models under a tool on the project page', () => {
  it('a priced tool keeps its cents when another tool has usage with no price', () => {
    const [claude, codex] = toolModelsOf(read([tool('claude', 1.006), tool('codex', 0, true)]))
    expect(claude!.models[0]).toMatchObject({ usd: '1.01' })
    expect(claude!.models[0]).not.toHaveProperty('at_least_usd')
    expect(codex!.models[0]).toMatchObject({ at_least_usd: '0.00' })
  })
})
