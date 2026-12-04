import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RUN_FIELD_LABELS, RUN_FIELD_GROUPS, NESTED_FIELD_LABELS, runFieldLabel } from '../../../shared/workers/run-field-labels'
import { buildRunRecord, zeroLine, formatRunValue, OTHER_GROUP } from '../../../shared/workers/run-record'

const WORKERS_DIR = resolve(import.meta.dirname, '../../../server/workers') + '/'
const MAIL_RUN = resolve(import.meta.dirname, '../../../server/alerts/mail/run.ts')

function keysInSource(s: string, file: string, keys: Map<string, string> = new Map()): Map<string, string> {
  for (const m of s.matchAll(/export interface (\w*(?:Result|Summary|Report))\b[^{]*\{/g)) {
    let i = m.index! + m[0].length
    let depth = 1
    const start = i
    while (depth > 0 && i < s.length) {
      if (s[i] === '{') depth++
      else if (s[i] === '}') depth--
      i++
    }
    for (const k of s.slice(start, i - 1).matchAll(/^\s+(?:readonly\s+)?(['\w]+)\??:/gm)) {
      if (!keys.has(k[1]!)) keys.set(k[1]!, `${m[1]} in ${file.split('/').pop()}`)
    }
  }
  return keys
}

function resultKeys(): Map<string, string> {
  const files = [
    ...readdirSync(WORKERS_DIR).filter((f) => f.endsWith('.ts') && f !== 'dispatch.ts').map((f) => WORKERS_DIR + f),
    MAIL_RUN,
  ]
  const keys = new Map<string, string>()
  for (const f of files) keysInSource(readFileSync(f, 'utf8'), f, keys)
  return keys
}

describe('run field labels', () => {
  it('finds the worker result types (the scan is live)', () => {
    expect(resultKeys().size).toBeGreaterThan(200)
  })

  it('flags a result key that has no label (negative control)', () => {
    const keys = keysInSource('export interface FooResult {\n  zzUnlabelledCounter: number\n}\n', 'foo.ts')
    expect([...keys.keys()].filter((k) => runFieldLabel(k) === null)).toEqual(['zzUnlabelledCounter'])
  })

  it('every key a worker result can carry has a label, so a new field gets one', () => {
    const missing = [...resultKeys()].filter(([k]) => runFieldLabel(k) === null).map(([k, where]) => `${k} (${where})`)
    expect(missing).toEqual([])
  })

  it('labels are plain: no code, no cost centre, no em dash, not too long, a known group', () => {
    for (const [key, l] of Object.entries(RUN_FIELD_LABELS)) {
      expect(l.label.trim(), key).not.toBe('')
      expect(l.label.length, key).toBeLessThan(61)
      expect(l.label, key).not.toMatch(/cost centre|—|_/i)
      expect(RUN_FIELD_GROUPS as readonly string[], key).toContain(l.group)
    }
  })
})

describe('buildRunRecord', () => {
  it('labels known keys, groups them and folds zero counters into one line', () => {
    const v = buildRunRecord({ placed: 3, provisioned: 0, conflicts: 0, deriveMs: 526 })
    const rows = v.sections.flatMap((s) => s.rows)
    expect(rows.find((r) => r.key === 'placed')?.label).toBe(RUN_FIELD_LABELS.placed!.label)
    expect(rows.find((r) => r.key === 'deriveMs')?.value).toBe('526 ms')
    expect(v.zeros.map((z) => z.key).sort()).toEqual(['conflicts', 'provisioned'])
    expect(zeroLine(v.zeros)).toMatch(/^Nothing this run for: /)
    expect(zeroLine([])).toBeNull()
  })

  it('shows an unknown key exactly as it is, under Other fields, last', () => {
    const v = buildRunRecord({ brandNewThing: 7, placed: 1 })
    const last = v.sections[v.sections.length - 1]!
    expect(last.group).toBe(OTHER_GROUP)
    expect(last.rows).toEqual([{ key: 'brandNewThing', label: 'brandNewThing', value: '7', raw: true }])
  })

  it('keeps an unknown zero visible rather than folding it away', () => {
    const v = buildRunRecord({ brandNewThing: 0 })
    expect(v.zeros).toEqual([])
    expect(v.sections[0]!.rows[0]!.value).toBe('0')
  })

  it('shows one level of nested numbers as labelled rows and deeper data as JSON', () => {
    const v = buildRunRecord({ rowsByTool: { claude: 4 }, perOrg: { a: { b: 1 } } })
    const rows = v.sections.flatMap((s) => s.rows)
    expect(rows.some((r) => r.label.includes(': ') && r.value === '4')).toBe(true)
    expect(v.complex.map((c) => c.key)).toEqual(['a'])
    expect(v.complex[0]!.label).toContain(': ')
    expect(v.complex[0]!.json).toContain('"b": 1')
  })

  it('writes the children of a labelled object in words, never the key or a code', () => {
    const v = buildRunRecord({
      parseCounters: { rejectedModel: 0, rejectedActivity: 2 },
      costingRungs: { rateCard: 5, provider: 0 },
      sourceCoverage: { status: 'rows-arrived', rowsDropped: 0, rowsReceived: 12, windowMinutes: 60 },
    })
    const rows = v.sections.flatMap((s) => s.rows)
    expect(rows.every((r) => !r.raw)).toBe(true)
    expect(rows.map((r) => r.label)).toContain('How spend was priced: Priced from a price list')
    expect(rows.find((r) => r.key === 'status')).toMatchObject({ label: 'Whether every source was covered: Whether usage arrived', value: 'Rows arrived' })
    expect(rows.map((r) => r.label).join('|')).not.toMatch(/rejectedModel|rateCard|rowsDropped|rows-arrived/)
    expect(v.zeros.map((z) => z.key).sort()).toEqual(['provider', 'rejectedModel', 'rowsDropped'])
  })

  it('the production sourceCoverage shape, with its nested usageArrival object, keeps its scalars in words', () => {
    const v = buildRunRecord({
      sourceCoverage: {
        status: 'rows-arrived', rowsReceived: 12, rowsDropped: 0, windowMinutes: 60,
        usageArrival: { records: 9, newestSettledUsageAt: '2026-11-25T09:00:00.000Z', settledUsageRecords: 4, brandNew: 1 },
      },
    })
    const rows = v.sections.flatMap((s) => s.rows)
    expect(rows.find((r) => r.key === 'status')).toMatchObject({ label: 'Whether every source was covered: Whether usage arrived', value: 'Rows arrived' })
    expect(rows.find((r) => r.key === 'rowsReceived')).toMatchObject({ label: 'Whether every source was covered: Rows received' })
    expect(v.complex).toEqual([])
    expect(rows.find((r) => r.key === 'newestSettledUsageAt')).toMatchObject({
      label: 'Whether every source was covered: Usage that arrived: Newest settled usage',
      raw: false,
    })
    expect(rows.find((r) => r.key === 'settledUsageRecords')).toMatchObject({ label: 'Whether every source was covered: Usage that arrived: Usage lines that were settled' })
    expect(rows.find((r) => r.key === 'brandNew')).toMatchObject({ raw: true })
    expect(rows.filter((r) => !r.raw).map((r) => r.label).join('|')).not.toMatch(/newestSettledUsageAt|settledUsageRecords/)
    expect(buildRunRecord({ sourceCoverage: { status: 'unknown', usageArrival: null } }).complex).toEqual([])
  })

  it('a child with no label of its own stays raw, under a labelled parent or an unknown one', () => {
    const known = buildRunRecord({ parseCounters: { brandNewCounter: 3 } }).sections.flatMap((s) => s.rows)[0]!
    expect(known).toMatchObject({ label: 'Usage lines that could not be read: brandNewCounter', raw: true })
    const unknown = buildRunRecord({ mysteryGroup: { brandNewCounter: 3 } }).sections.flatMap((s) => s.rows)[0]!
    expect(unknown.raw).toBe(true)
  })

  it('every nested label is plain', () => {
    for (const [parent, kids] of Object.entries(NESTED_FIELD_LABELS)) {
      expect(runFieldLabel(parent.split('.')[0]!), parent).not.toBeNull()
      for (const [k, l] of Object.entries(kids)) expect(l, `${parent}.${k}`).not.toMatch(/cost centre|—|_|[a-z][A-Z]/)
    }
  })

  it('skips the keys the caller renders itself', () => {
    const v = buildRunRecord({ conditions: { x: 1 }, placed: 1 }, new Set(['conditions']))
    expect(v.complex).toEqual([])
  })

  it('writes values in words: Yes or No, None, units', () => {
    expect(formatRunValue(true, 'flag')).toBe('Yes')
    expect(formatRunValue(false, 'flag')).toBe('No')
    expect(formatRunValue(null, null)).toBe('None')
    expect(formatRunValue('', 'text')).toBe('None')
    expect(formatRunValue(1500, 'ms')).toBe('1,500 ms')
    expect(formatRunValue(12, 'minutes')).toBe('12 min')
    expect(formatRunValue(80, 'mb')).toBe('80 MB')
  })
})
