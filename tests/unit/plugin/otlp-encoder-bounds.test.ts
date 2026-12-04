import { describe, it, expect } from 'vitest'
import {
  safeIntString,
  jsonArrayLength,
  encodeExportLogsServiceRequest,
  transcodeChatSpans,
} from '../../../plugin/scripts/otlp-logs.mjs'

describe('safeIntString bounds the digit string before BigInt', () => {
  it('still converts ordinary values', () => {
    expect(safeIntString('12345')).toBe('12345')
    expect(safeIntString(42)).toBe('42')
    expect(safeIntString('  7 ')).toBe('7')
    expect(safeIntString(null)).toBe('0')
    expect(safeIntString('nope')).toBe('0')
  })

  it('accepts a value far larger than any real token count', () => {
    expect(safeIntString('9'.repeat(39))).toBe('9'.repeat(39))
  })

  it('refuses an absurd digit string rather than doing the work', () => {
    expect(safeIntString('9'.repeat(100_000))).toBe('0')
  })
})

describe('jsonArrayLength refuses to parse an oversized string', () => {
  it('still counts a normal array', () => {
    expect(jsonArrayLength('[1,2,3]')).toBe(3)
    expect(jsonArrayLength([1, 2])).toBe(2)
    expect(jsonArrayLength('not json')).toBeNull()
    expect(jsonArrayLength(null)).toBeNull()
  })

  it('does not parse a multi-megabyte attribute to learn a number', () => {
    const huge = `[${'1,'.repeat(2_000_000)}1]`
    expect(huge.length).toBeGreaterThan(64 * 1024)
    expect(jsonArrayLength(huge)).toBeNull()
  })
})

describe('safeIntString keeps the numeric fall-through it needs', () => {
  it('still converts a decimal-shaped attribute — a real Copilot value', () => {
    expect(safeIntString('24278.0')).toBe('24278')
    expect(safeIntString('1e3')).toBe('1000')
  })
})

describe('the outermost encoder never drops a record', () => {
  const record = (bytes: number) => ({
    resource: { attributes: [] },
    scopeLogs: [
      {
        logRecords: [
          {
            timeUnixNano: '1780825137573805196',
            body: { stringValue: 'x'.repeat(bytes) },
            attributes: [],
          },
        ],
      },
    ],
  })

  it('encodes every resourceLogs entry, however large the batch', () => {
    const one = encodeExportLogsServiceRequest({ resourceLogs: [record(5 * 1024 * 1024)] })
    const three = encodeExportLogsServiceRequest({
      resourceLogs: [record(5 * 1024 * 1024), record(5 * 1024 * 1024), record(5 * 1024 * 1024)],
    })
    expect(three.length, 'the encoder dropped records instead of encoding them').toBe(one.length * 3)
  })

  it('a single oversized record is still encoded, never silently emptied', () => {
    const out = encodeExportLogsServiceRequest({ resourceLogs: [record(9 * 1024 * 1024)] })
    expect(out.length, 'an over-large batch encoded to nothing — callers would report it sent').toBeGreaterThan(9 * 1024 * 1024)
  })
})

describe('an out-of-range timestamp does not take the batch down', () => {
  it('encodes a batch whose span carries a 25-digit endTimeUnixNano', () => {
    const span = {
      name: 'chat',
      endTimeUnixNano: '9'.repeat(25),
      attributes: [{ key: 'gen_ai.operation.name', value: { stringValue: 'chat' } }],
    }
    const records = transcodeChatSpans([span], { instanceId: 'inst-1' })
    const payload = {
      resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ logRecords: records }] }],
    }
    expect(() => encodeExportLogsServiceRequest(payload)).not.toThrow()
  })
})
