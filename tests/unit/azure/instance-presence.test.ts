import { describe, it, expect } from 'vitest'
import {
  buildInstancePresenceKql,
  parseInstancePresenceRow,
  PRESENCE_KQL_PROJECTION,
} from '../../../server/azure/reader'

const ID = '11111111-1111-4111-8111-111111111111'

describe('buildInstancePresenceKql', () => {
  it('queries the table Claude telemetry actually lands in', () => {
    expect(buildInstancePresenceKql(ID, 24).trimStart().startsWith('OTelLogs')).toBe(true)
  })

  it('scopes to the instance and the requested window', () => {
    const kql = buildInstancePresenceKql(ID, 168)
    expect(kql).toContain(`tostring(ResourceAttributes['tokenscope.instance_id']) == '${ID}'`)
    expect(kql).toContain('ago(168h)')
  })

  it('projects exactly the four columns the parser reads, in the fallback order', () => {
    const kql = buildInstancePresenceKql(ID, 24)
    const emitted = [...kql.matchAll(/(\w+)\s*=\s*(?:count\(|countif\(|min\(|max\()/g)].map((m) => m[1])
    expect(emitted).toEqual([...PRESENCE_KQL_PROJECTION])
  })

  it('summarises with the aggregates the parser expects', () => {
    const kql = buildInstancePresenceKql(ID, 24)
    expect(kql).toContain('Records = count()')
    expect(kql).toContain('FirstSeen = min(TimeGenerated)')
    expect(kql).toContain('LastSeen = max(TimeGenerated)')
  })

  it('emits the pipeline as an EXACT clause sequence — every clause present and live', () => {
    const lines = buildInstancePresenceKql(ID, 24).split('\n').map((l) => l.trim()).filter(Boolean)
    expect(lines).toEqual([
      'OTelLogs',
      '| where TimeGenerated > ago(24h)',
      `| where tostring(ResourceAttributes['tokenscope.instance_id']) == '${ID}'`,
      '| summarize Records = count(),',
      "UsageRecords = countif(tostring(Attributes['event.name']) == 'api_request' or tostring(Body) == 'api_request'),",
      'FirstSeen = min(TimeGenerated),',
      'LastSeen = max(TimeGenerated)',
    ])
  })

  it('counts EVERYTHING for the instance, not just api_request', () => {
    const kql = buildInstancePresenceKql(ID, 24)
    const whereLines = kql.split('\n').filter((l) => l.includes('| where'))
    expect(whereLines).toHaveLength(2)
    expect(kql).toContain('UsageRecords = countif')
    expect(kql).toContain('api_request')
  })

  it('applies NO watermark — it must be able to contradict the joiner', () => {
    expect(buildInstancePresenceKql(ID, 24)).not.toContain('TimeGenerated > datetime(')
  })

  it('clamps the window to sane whole hours', () => {
    expect(buildInstancePresenceKql(ID, 0)).toContain('ago(1h)')
    expect(buildInstancePresenceKql(ID, -5)).toContain('ago(1h)')
    expect(buildInstancePresenceKql(ID, 1.9)).toContain('ago(1h)')
    expect(buildInstancePresenceKql(ID, 99_999)).toContain(`ago(${24 * 90}h)`)
  })
})

describe('parseInstancePresenceRow', () => {
  const COLS = ['Records', 'UsageRecords', 'FirstSeen', 'LastSeen']

  it('maps the single summarize row', () => {
    const first = new Date('2026-07-16T01:00:00.000Z')
    const last = new Date('2026-07-24T09:30:00.000Z')
    expect(parseInstancePresenceRow(COLS, [[912, 900, first, last]])).toEqual({
      records: 912,
      usageRecords: 900,
      firstSeen: first.toISOString(),
      lastSeen: last.toISOString(),
    })
  })

  it('is column-keyed, so projection order does not matter', () => {
    const reordered = ['LastSeen', 'Records', 'FirstSeen', 'UsageRecords']
    const r = parseInstancePresenceRow(reordered, [[null, 7, null, 3]])
    expect(r.records).toBe(7)
    expect(r.usageRecords).toBe(3)
  })

  it('reads a genuine zero row as zero (KQL scalar aggregation always returns one row)', () => {
    expect(parseInstancePresenceRow(COLS, [[0, 0, null, null]])).toEqual({
      records: 0,
      usageRecords: 0,
      firstSeen: null,
      lastSeen: null,
    })
  })

  it('reads an EMPTY table as zeroes — the caller, not the parser, decides what that means', () => {
    expect(parseInstancePresenceRow(COLS, [])).toEqual({
      records: 0,
      usageRecords: 0,
      firstSeen: null,
      lastSeen: null,
    })
  })

  it('tolerates string timestamps and non-numeric counts without inventing values', () => {
    const r = parseInstancePresenceRow(COLS, [['12', 'not-a-number', '2026-07-24T09:30:00.000Z', 'nonsense']])
    expect(r.records).toBe(12)
    expect(r.usageRecords).toBe(0)
    expect(r.firstSeen).toBe('2026-07-24T09:30:00.000Z')
    expect(r.lastSeen).toBeNull()
  })
})
