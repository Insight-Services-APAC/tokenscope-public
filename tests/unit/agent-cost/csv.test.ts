import { describe, it, expect } from 'vitest'
import { CsvParser, csvRows, parseCsv } from '../../../server/agent-cost/csv'

describe('csv reader', () => {
  it('reads plain rows, CRLF and a missing final newline', () => {
    expect(parseCsv('a,b\r\n1,2\r\n3,4')).toEqual([['a', 'b'], ['1', '2'], ['3', '4']])
  })

  it('reads quoted fields with commas, doubled quotes and newlines', () => {
    expect(parseCsv('a,b\n"x,1","he said ""hi"""\n"line1\nline2",z\n')).toEqual([
      ['a', 'b'],
      ['x,1', 'he said "hi"'],
      ['line1\nline2', 'z'],
    ])
  })

  it('drops a byte order mark and blank lines, keeps empty fields', () => {
    expect(parseCsv('﻿a,b\n\n1,\n,2\n')).toEqual([['a', 'b'], ['1', ''], ['', '2']])
  })

  it('gives the same rows however the text is cut into chunks', () => {
    const text = '﻿a,b\r\n"q""x","l1\r\nl2"\r\n5,6\n'
    const whole = parseCsv(text)
    for (let size = 1; size <= 7; size++) {
      const p = new CsvParser()
      const rows: string[][] = []
      for (let i = 0; i < text.length; i += size) rows.push(...p.push(text.slice(i, i + size)))
      rows.push(...p.finish())
      expect(rows, `chunk ${size}`).toEqual(whole)
    }
  })

  it('refuses a file that ends inside a quote', () => {
    expect(() => parseCsv('a\n"open')).toThrow(/quoted/)
  })

  it('streams from an async source', async () => {
    async function* src() {
      yield 'a,b\n1,'
      yield '2\n'
    }
    const out: string[][] = []
    for await (const r of csvRows(src())) out.push(r)
    expect(out).toEqual([['a', 'b'], ['1', '2']])
  })
})
