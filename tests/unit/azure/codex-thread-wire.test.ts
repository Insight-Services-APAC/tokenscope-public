import { describe, expect, it } from 'vitest'
import { buildSessionUsageKql, parseLogAnalyticsRows } from '../../../server/azure/reader'

const baseRow = {
  TokenType: 'output',
  Tokens: 0,
  Model: 'codex-mixed-models',
  TsEvent: '2026-12-16T12:00:01Z',
  SourceRunId: 'codex-fixture-event',
  ClaudeSessionId: '9a1e0000-0000-4000-8000-000000000001',
  QuerySource: 'codex-thread-usage',
  CodexUsdMicros: '33814',
  CodexCostSource: 'native-usd',
  CodexPreviousObservedAt: '2026-12-16T12:00:00.000000000Z',
  CodexCreditMicros: '12000',
  CodexAccountClass: 'personal',
}

function parse(row: Record<string, string | number>) {
  return parseLogAnalyticsRows(Object.keys(row), [Object.values(row)])
}

describe('Codex thread usage rows', () => {
  it('keeps a cost-only record, precise micros and a normalised interval bound', () => {
    const records = parse(baseRow)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      tokens: 0,
      codexUsdMicros: 33_814,
      codexCostSource: 'native-usd',
      codexPreviousObservedAt: '2026-12-16T12:00:00.000Z',
      codexCreditMicros: 12_000,
      codexAccountClass: 'personal',
    })
  })

  it('drops unbounded amounts and invalid evidence without erasing measured tokens', () => {
    const [record] = parse({
      ...baseRow,
      Tokens: 12,
      CodexUsdMicros: '100000000000000',
      CodexCreditMicros: '-1',
      CodexPreviousObservedAt: '2026-02-30T12:00:00Z',
      OpenAiWorkspaceHash: 'f'.repeat(64),
    })
    expect(record).toMatchObject({ tokens: 12, openaiWorkspaceHash: 'f'.repeat(64) })
    for (const field of [
      'codexUsdMicros',
      'codexCostSource',
      'codexCreditMicros',
      'codexPreviousObservedAt',
      'codexAccountClass',
    ]) {
      expect(record).not.toHaveProperty(field)
    }
    expect(parse({ ...baseRow, CodexCostSource: 'other', CodexCreditMicros: '' })).toEqual([])
    expect(parse({ ...baseRow, QuerySource: 'main' })).toEqual([])
    expect(parse({ ...baseRow, SourceRunId: 'missing request identity' })).toEqual([])
  })

  it('keeps a bounded price hold without treating it as measured zero', () => {
    const [record] = parse({ ...baseRow, Tokens: 12, CodexUsdMicros: '', CodexCostSource: 'overlap-held' })
    expect(record).toMatchObject({ tokens: 12, codexPricingHeld: true })
    expect(record).not.toHaveProperty('codexUsdMicros')
  })

  it.each(['', '2026-12-16T12:00:02Z', '2025-12-16T12:00:00Z'])(
    'preserves measured tokens without amounts or a comparison bound for %j',
    (previous) => {
      const [record] = parse({ ...baseRow, Tokens: 19, CodexPreviousObservedAt: previous })
      expect(record).toMatchObject({ tokens: 19 })
      expect(record).not.toHaveProperty('codexUsdMicros')
      expect(record).not.toHaveProperty('codexCreditMicros')
      expect(record).not.toHaveProperty('codexPreviousObservedAt')
      expect(parse({ ...baseRow, CodexPreviousObservedAt: previous })).toEqual([])
    },
  )

  it('only admits recent arrivals behind a watermark for Codex thread reports and backfills', () => {
    const device = '9a1e0000-0000-4000-8000-000000000001'
    const watermark = new Date('2026-12-16T11:00:00Z')
    expect(buildSessionUsageKql(device, watermark, undefined, true)).toContain(
      "or ((tostring(Attributes['query_source']) == 'codex-thread-usage' or tostring(ResourceAttributes['tokenscope.backfill']) == 'true') and ingestion_time() > ago(24h))",
    )
    expect(buildSessionUsageKql(device, watermark)).not.toContain('ingestion_time()')
  })
})
