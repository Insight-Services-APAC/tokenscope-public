import { describe, it, expect } from 'vitest'
import { classifyTelemetry } from '../../../server/utils/telemetry-verdict'

describe('classifyTelemetry', () => {
  it('ingest has records, ledger has none → OUR side (the joiner)', () => {
    const r = classifyTelemetry({ ingest: { records: 900, usageRecords: 900 }, attributedRecords: 0 })
    expect(r.verdict).toBe('ingested-not-attributed')
    expect(r.side).toBe('server')
  })

  it('ingest has nothing, ledger has nothing → the CLIENT side', () => {
    const r = classifyTelemetry({ ingest: { records: 0, usageRecords: 0 }, attributedRecords: 0 })
    expect(r.verdict).toBe('absent-from-ingest')
    expect(r.side).toBe('client')
  })

  it('both sides have records → the window is healthy, not an outage', () => {
    const r = classifyTelemetry({ ingest: { records: 900, usageRecords: 900 }, attributedRecords: 850 })
    expect(r.verdict).toBe('attributed')
    expect(r.side).toBe('none')
  })

  it('ingest unreadable → UNANSWERABLE, never "the client sent nothing"', () => {
    const r = classifyTelemetry({ ingest: null, attributedRecords: 0 })
    expect(r.verdict).toBe('unanswerable')
    expect(r.side).toBeNull()
    const absent = classifyTelemetry({ ingest: { records: 0, usageRecords: 0 }, attributedRecords: 0 })
    expect(r.verdict).not.toBe(absent.verdict)
  })

  it('unreadable ingest stays unanswerable even when the ledger HAS rows', () => {
    const r = classifyTelemetry({ ingest: null, attributedRecords: 500 })
    expect(r.verdict).toBe('unanswerable')
  })

  it('ledger rows with no ingest rows → flagged as a window problem, not a fault', () => {
    const r = classifyTelemetry({ ingest: { records: 0, usageRecords: 0 }, attributedRecords: 42 })
    expect(r.verdict).toBe('attributed-beyond-ingest-window')
    expect(r.side).toBeNull()
    expect(r.interpretation).toMatch(/shorter window/i)
  })

  it('records present but NONE carrying usage → the CLIENT side, and NOT the joiner', () => {
    const r = classifyTelemetry({ ingest: { records: 12, usageRecords: 0 }, attributedRecords: 0 })
    expect(r.verdict).toBe('ingested-without-usage')
    expect(r.side).toBe('client')
    expect(r.interpretation).toMatch(/re-read will not help/i)
  })

  it('usage records present → the joiner, not the client', () => {
    const r = classifyTelemetry({ ingest: { records: 12, usageRecords: 12 }, attributedRecords: 0 })
    expect(r.verdict).toBe('ingested-not-attributed')
    expect(r.side).toBe('server')
  })

  it('every verdict carries a non-empty, actionable interpretation', () => {
    const inputs = [
      { ingest: null, attributedRecords: 0 },
      { ingest: { records: 0, usageRecords: 0 }, attributedRecords: 0 },
      { ingest: { records: 0, usageRecords: 0 }, attributedRecords: 5 },
      { ingest: { records: 5, usageRecords: 0 }, attributedRecords: 0 },
      { ingest: { records: 5, usageRecords: 5 }, attributedRecords: 0 },
      { ingest: { records: 5, usageRecords: 5 }, attributedRecords: 5 },
    ]
    for (const input of inputs) {
      const r = classifyTelemetry(input)
      expect(r.interpretation.length).toBeGreaterThan(40)
    }
    expect([...new Set(inputs.map((i) => classifyTelemetry(i).verdict))].sort()).toEqual([
      'absent-from-ingest',
      'attributed',
      'attributed-beyond-ingest-window',
      'ingested-not-attributed',
      'ingested-without-usage',
      'unanswerable',
    ])
  })
})
