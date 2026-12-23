import { describe, it, expect } from 'vitest'
import { figuresOf } from '../../../server/ai-budget/units'
import type { BilledUnitRow } from '../../../server/billed/billed-unit-reader'

const row = (over: Partial<BilledUnitRow>): BilledUnitRow => ({
  unitId: 'u', tool: 'copilot-usage', provider: 'github', costClass: 'metered', grain: 'month', amountUsd: 0, credits: 0, seats: null, complete: true, unpriced: 0, charged: true, ...over,
})

describe('figuresOf keeps unclassified Copilot dollars out of the chargeable claim', () => {
  const rows = [
    row({ costClass: 'metered', amountUsd: 300 }),
    row({ costClass: 'seat', tool: 'copilot-license', amountUsd: 200 }),
    row({ costClass: 'unclassified', tool: 'copilot-unclassified', amountUsd: 55 }),
  ]

  it('counts the unclassified amount, names it, and does not mark the figure chargeable', () => {
    const [f] = figuresOf(rows, 'chargeback')
    expect(f).toMatchObject({ tool: 'github', usd: 555, unclassified_usd: 55, chargeable: false })
  })

  it('marks the figure chargeable only when nothing in it is unclassified, and only in chargeback mode', () => {
    expect(figuresOf(rows.slice(0, 2), 'chargeback')[0]).toMatchObject({ usd: 500, unclassified_usd: 0, chargeable: true })
    expect(figuresOf(rows.slice(0, 2), 'pool-utilisation')[0]).toMatchObject({ chargeable: false })
  })

  it('an OpenAI amount with no price is unknown, while a GitHub bill still settling keeps its amount', () => {
    const f = figuresOf(
      [row({ provider: 'openai', tool: 'codex', amountUsd: 0, complete: false, grain: 'day' }), row({ costClass: 'metered', amountUsd: 0, complete: false })],
      'chargeback',
    )
    expect(f.find((x) => x.tool === 'openai')).toMatchObject({ usd: null, complete: false })
    expect(f.find((x) => x.tool === 'github')?.usd ?? 0).toBe(0)
  })

  it('an OpenAI amount of a person with no price of their own is not complete, though the day is known', () => {
    const [f] = figuresOf([row({ provider: 'openai', tool: 'codex', amountUsd: 4, unpriced: 1, grain: 'day' })], 'chargeback')
    expect(f).toMatchObject({ usd: 4, complete: false })
  })

  it('Claude is chargeable and Microsoft never is', () => {
    const f = figuresOf(
      [row({ provider: 'anthropic', tool: 'claude-code', amountUsd: 40, grain: 'day' }), row({ provider: 'microsoft', tool: 'm365-copilot', costClass: 'indicative', amountUsd: 9 })],
      'chargeback',
    )
    expect(f.find((x) => x.tool === 'anthropic')?.chargeable).toBe(true)
    expect(f.find((x) => x.tool === 'microsoft')).toMatchObject({ chargeable: false, estimated: true })
  })
})
