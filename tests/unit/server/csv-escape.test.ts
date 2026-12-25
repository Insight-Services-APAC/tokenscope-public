import { describe, it, expect } from 'vitest'
import { csvEscape } from '../../../server/utils/csv-escape'

describe('csvEscape', () => {
  it('returns plain values unchanged', () => {
    expect(csvEscape('abc')).toBe('abc')
    expect(csvEscape('123')).toBe('123')
    expect(csvEscape('')).toBe('')
  })

  it('prefixes formula-leading characters with a single quote', () => {
    expect(csvEscape('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(csvEscape('+1+1')).toBe("'+1+1")
    expect(csvEscape('-5')).toBe("'-5")
    expect(csvEscape('@mention')).toBe("'@mention")
  })

  it('handles tab + CR as formula leaders, and wraps them', () => {
    expect(csvEscape('\tleading-tab')).toBe('"\'\tleading-tab"')
    expect(csvEscape('\rcr')).toBe('"\'\rcr"')
  })

  it('does not double-prefix when value already starts with apostrophe', () => {
    expect(csvEscape("'safe")).toBe("'safe")
  })

  it('wraps values containing commas, quotes, or newlines and escapes embedded quotes', () => {
    expect(csvEscape('a,b')).toBe('"a,b"')
    expect(csvEscape('she said "hi"')).toBe('"she said ""hi"""')
    expect(csvEscape('line1\nline2')).toBe('"line1\nline2"')
  })

  it('combines formula prefix and quote wrapping when both apply', () => {
    expect(csvEscape('=A1,B1')).toBe('"\'=A1,B1"')
  })

  it('wraps a cell holding ; or a tab, which some spreadsheets split on', () => {
    expect(csvEscape('x;=1+1')).toBe('"x;=1+1"')
    expect(csvEscape('a\tb')).toBe('"a\tb"')
  })
})
