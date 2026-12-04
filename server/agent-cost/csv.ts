export class CsvParser {
  private field = ''
  private row: string[] = []
  private inQuotes = false
  private quoteSeen = false
  private crSeen = false
  private started = false
  private rowHasContent = false

  push(text: string): string[][] {
    const out: string[][] = []
    let s = text
    if (!this.started && s.length > 0) {
      this.started = true
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1)
    }
    let start = 0
    const n = s.length
    const flushField = (end: number) => {
      this.field += s.slice(start, end)
    }
    let i = 0
    while (i < n) {
      const c = s[i]!
      if (this.crSeen) {
        this.crSeen = false
        if (c === '\n') {
          i++
          start = i
          continue
        }
      }
      if (this.quoteSeen) {
        this.quoteSeen = false
        if (c === '"') {
          this.field += '"'
          i++
          start = i
          continue
        }
        this.inQuotes = false
      }
      if (this.inQuotes) {
        if (c === '"') {
          flushField(i)
          this.quoteSeen = true
          i++
          start = i
        } else {
          i++
        }
        continue
      }
      if (c === '"' && this.field === '' && start === i) {
        this.inQuotes = true
        this.rowHasContent = true
        i++
        start = i
      } else if (c === ',') {
        flushField(i)
        this.endField()
        i++
        start = i
      } else if (c === '\n' || c === '\r') {
        flushField(i)
        const r = this.endRow()
        if (r) out.push(r)
        if (c === '\r') this.crSeen = true
        i++
        start = i
      } else {
        i++
      }
    }
    if (start < n) this.field += s.slice(start, n)
    return out
  }

  finish(): string[][] {
    if (this.quoteSeen) {
      this.quoteSeen = false
      this.inQuotes = false
    }
    if (this.inQuotes) throw new Error('CSV ends inside a quoted field')
    const r = this.endRow()
    return r ? [r] : []
  }

  private endField(): void {
    this.row.push(this.field)
    this.field = ''
    this.rowHasContent = true
  }

  private endRow(): string[] | null {
    if (!this.rowHasContent && this.field === '' && this.row.length === 0) return null
    this.row.push(this.field)
    const r = this.row
    this.row = []
    this.field = ''
    this.rowHasContent = false
    return r
  }
}

export function parseCsv(text: string): string[][] {
  const p = new CsvParser()
  return [...p.push(text), ...p.finish()]
}

export async function* csvRows(chunks: AsyncIterable<string>): AsyncGenerator<string[]> {
  const p = new CsvParser()
  for await (const chunk of chunks) {
    for (const r of p.push(chunk)) yield r
  }
  for (const r of p.finish()) yield r
}
