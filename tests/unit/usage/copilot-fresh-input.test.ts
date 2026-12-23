import { describe, expect, it } from 'vitest'
import type { UsageRecord } from '../../../server/azure/reader'
import { withFreshCopilotInput } from '../../../server/usage/copilot-fresh-input'

const rec = (tokenType: UsageRecord['tokenType'], tokens: number, over: Partial<UsageRecord> = {}): UsageRecord => ({
  tokenType,
  tokens,
  model: 'gpt-6.1-terra',
  tsEvent: '2026-12-22T12:22:36.722Z',
  claudeSessionId: 'conv-1',
  sourceRunId: 'call-1',
  ...over,
})
const inputs = (out: ReturnType<typeof withFreshCopilotInput>) =>
  out.filter((r) => r.tokenType === 'input').map((r) => [r.tokens, r.reportedInputTokens])

describe('Copilot input without its cache tokens', () => {
  it('takes cache reads and writes off the input and keeps the count as sent', () => {
    const out = withFreshCopilotInput([rec('input', 47010), rec('output', 669), rec('cache-read', 34880), rec('cache-write', 12124)])
    expect(inputs(out)).toEqual([[6, 47010]])
    expect(out.filter((r) => r.tokenType !== 'input').map((r) => [r.tokenType, r.tokens, r.reportedInputTokens])).toEqual([
      ['output', 669, undefined],
      ['cache-read', 34880, undefined],
      ['cache-write', 12124, undefined],
    ])
  })

  it('keeps an input row that comes to 0, and leaves one smaller than its cache as it was sent', () => {
    expect(inputs(withFreshCopilotInput([rec('input', 100), rec('cache-read', 100)]))).toEqual([[0, 100]])
    expect(inputs(withFreshCopilotInput([rec('input', 100), rec('cache-read', 90), rec('cache-write', 40)]))).toEqual([[100, 100]])
  })

  it('leaves a call without cache tokens as it was sent', () => {
    expect(inputs(withFreshCopilotInput([rec('input', 100), rec('output', 5)]))).toEqual([[100, 100]])
  })

  it('matches cache tokens to their own call only', () => {
    const other: Partial<UsageRecord>[] = [
      { sourceRunId: 'call-2' },
      { claudeSessionId: 'conv-2' },
      { model: 'claude-opus-5-5' },
      { tsEvent: '2026-12-22T12:22:37.000Z' },
    ]
    for (const over of other) {
      expect(inputs(withFreshCopilotInput([rec('input', 100), rec('cache-read', 60, over)]))).toEqual([[100, 100]])
    }
  })

  it('takes the cache off once when the log holds the call twice', () => {
    const call = [rec('input', 100), rec('cache-read', 60), rec('cache-write', 30)]
    expect(inputs(withFreshCopilotInput([...call, ...call]))).toEqual([[10, 100], [10, 100]])
  })
})
