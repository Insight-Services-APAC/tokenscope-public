import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  aggregateRun,
  deliveredThrough,
  discoverRuns,
  discoverRunsWithNotes,
  deliveryOf,
  aggregateMonth,
  groupMonths,
  formatMicro,
  toScaled,
  foundryResourceOf,
  parseExportDate,
  parseManifest,
  parseTags,
  readCostRow,
  resolveColumns,
  runDelivered,
  type ExportRun,
  type RunAggregate,
} from '../../../server/agent-cost/export-read'
import type { BlobReader } from '../../../server/agent-cost/blob'
import { runAgentCostPull } from '../../../server/workers/agent-cost-pull'

const SC = 10n ** 18n
const fx = (n: string) => readFileSync(resolve(import.meta.dirname, '../../fixtures/agent-cost', n), 'utf8')

interface Fake {
  name: string
  body: string | Buffer
  lastModified: string
}

function fakeReader(blobs: Fake[]): BlobReader {
  return {
    async list(prefix, o) {
      const under = blobs.filter((b) => b.name.startsWith(prefix))
      if (o?.delimiter) {
        const prefixes = new Set<string>()
        for (const b of under) {
          const rest = b.name.slice(prefix.length)
          const i = rest.indexOf('/')
          if (i >= 0) prefixes.add(prefix + rest.slice(0, i + 1))
        }
        return { kind: 'ok', value: { blobs: [], prefixes: [...prefixes] } }
      }
      return { kind: 'ok', value: { blobs: under.map((b) => ({ name: b.name, lastModified: b.lastModified, size: b.body.length })), prefixes: [] } }
    },
    async get(name) {
      const b = blobs.find((x) => x.name === name)
      if (!b) return { kind: 'missing', status: 404, detail: 'not found' }
      return { kind: 'ok', value: { body: new Response(b.body).body!, contentLength: b.body.length } }
    },
    async getText(name) {
      const b = blobs.find((x) => x.name === name)
      return b ? { kind: 'ok', value: b.body.toString() } : { kind: 'missing', status: 404, detail: 'not found' }
    },
  }
}

const manifest = (runId: string, submitted: string | null, part: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    blobs: [{ blobName: part }],
    deliveryConfig: { fileFormat: 'Csv' },
    runInfo: { runId, ...(submitted ? { submittedTime: submitted } : {}), endDate: '2026-11-30T00:00:00Z' },
    ...extra,
  })

describe('tags', () => {
  it('parses with and without the outer braces', () => {
    expect(parseTags('"agent.name": "triage","env": "prod"')).toEqual({ 'agent.name': 'triage', env: 'prod' })
    expect(parseTags('{"agent.name":"triage"}')).toEqual({ 'agent.name': 'triage' })
    expect(parseTags('')).toEqual({})
    expect(parseTags('not json at all')).toBeNull()
  })
})

describe('resource id and dates', () => {
  it('truncates to the account and lowercases', () => {
    expect(foundryResourceOf('/subscriptions/S1/resourceGroups/RG/providers/Microsoft.CognitiveServices/accounts/Acct-One/projects/P1')).toBe(
      '/subscriptions/s1/resourcegroups/rg/providers/microsoft.cognitiveservices/accounts/acct-one',
    )
    expect(foundryResourceOf('/Subscriptions/S1/providers/Other.Thing/x/Y')).toBe('/subscriptions/s1/providers/other.thing/x/y')
  })

  it('reads United States and ISO dates and refuses unreal days', () => {
    expect(parseExportDate('11/01/2026')).toBe('2026-11-01')
    expect(parseExportDate('2026-11-03T00:00:00')).toBe('2026-11-03')
    expect(parseExportDate('02/31/2026')).toBeNull()
    expect(parseExportDate('x')).toBeNull()
  })
})

describe('USD rules', () => {
  const month = { from: '2026-11-01', to: '2026-11-30' }
  const tags = '{"agent.name":"a"}'
  const read = (header: string[], cells: string[]) => {
    const c = resolveColumns(header)
    if (!c.ok) throw new Error('columns')
    return readCostRow(c.index, cells, month)
  }
  const res = '/subscriptions/s/providers/Microsoft.CognitiveServices/accounts/x'

  it('takes the USD column when there is one', () => {
    expect(read(['Date', 'ResourceId', 'Tags', 'CostInBillingCurrency', 'CostInUsd', 'BillingCurrency'], ['2026-11-02', res, tags, '1.5', '1.0', 'EUR'])).toMatchObject({ usd: 1n * SC, billing: 15n * SC / 10n, currency: 'EUR' })
  })

  it('treats billing cost as dollars when billing currency is USD and there is no USD column', () => {
    expect(read(['Date', 'ResourceId', 'Tags', 'Cost', 'Currency'], ['2026-11-02', res, tags, '2.5', 'USD'])).toMatchObject({ usd: 25n * SC / 10n })
  })

  it('leaves dollars empty for another currency without a USD figure', () => {
    expect(read(['Date', 'ResourceId', 'Tags', 'Cost', 'Currency'], ['2026-11-02', res, tags, '2.5', 'EUR'])).toMatchObject({ usd: null, billing: 25n * SC / 10n })
    expect(read(['date', 'resourceId', 'tags', 'costInBillingCurrency', 'costInUsd', 'billingCurrency'], ['2026-11-02', res, tags, '2.5', '', 'EUR'])).toMatchObject({ usd: null })
  })

  it('skips untagged rows and counts bad ones', () => {
    const h = ['Date', 'ResourceId', 'Tags', 'CostInUsd', 'BillingCurrency']
    expect(read(h, ['2026-11-02', res, '{"env":"x"}', '1', 'USD'])).toEqual({ kind: 'skip' })
    expect(read(h, ['2026-12-02', res, tags, '1', 'USD'])).toEqual({ kind: 'malformed', day: null })
    expect(read(h, ['2026-11-02', res, tags, 'abc', 'USD'])).toEqual({ kind: 'malformed', day: '2026-11-02' })
    expect(read(h, ['2026-11-02', res, '{"agent.name": broken', '1', 'USD'])).toEqual({ kind: 'malformed', day: '2026-11-02' })
  })

  it('names the missing required columns', () => {
    expect(resolveColumns(['Date', 'Tags'])).toEqual({ ok: false, missing: ['ResourceId', 'CostInUsd or CostInBillingCurrency'] })
  })
})

describe('delivered rule', () => {
  const run = (runAt: string | null, windowEnd: string | null = null) => ({ monthFrom: '2026-11-01', monthTo: '2026-11-30', runAt, windowEnd })

  it('counts a day once a run started 24 hours after it ended', () => {
    expect(runDelivered(run('2026-11-05T00:00:00Z'))).toBe('2026-11-03')
    expect(runDelivered(run('2026-11-04T23:59:00Z'))).toBe('2026-11-02')
    expect(runDelivered(run('2026-12-03T01:00:00Z'))).toBe('2026-11-30')
    expect(runDelivered(run('2026-11-05T06:00:00Z', '2026-11-02'))).toBe('2026-11-02')
    expect(runDelivered(run('2026-11-02T06:00:00Z'))).toBeNull()
    expect(runDelivered(run(null))).toBeNull()
  })

  it('runs through months only while each earlier month is complete and adjacent', () => {
    const oct = (runAt: string) => ({ monthFrom: '2026-10-01', monthTo: '2026-10-31', runAt, windowEnd: null })
    const nov = run('2026-11-10T00:00:00Z')
    expect(deliveredThrough([oct('2026-11-05T00:00:00Z'), nov])).toBe('2026-11-08')
    expect(deliveredThrough([oct('2026-10-31T12:00:00Z'), nov])).toBe('2026-10-29')
    expect(deliveredThrough([{ ...oct('2026-11-05T00:00:00Z'), monthFrom: '2026-09-01', monthTo: '2026-09-30' }, nov])).toBe('2026-09-30')
    expect(deliveredThrough([])).toBeNull()
  })
})

describe('manifest', () => {
  it('reads the run info and the blob list, and tolerates a missing submitted time', () => {
    const m = parseManifest(fx('manifest.json'))!
    expect(m.runId).toBe('run-0001')
    expect(m.submittedTime).toBe('2026-11-05T06:00:00.000Z')
    expect(m.endDate).toBe('2026-11-05')
    expect(m.blobNames).toHaveLength(1)
    expect(parseManifest(manifest('r', null, 'p.csv'))!.submittedTime).toBeNull()
    expect(parseManifest('{nope')).toBeNull()
  })
})

describe('discoverRuns and aggregateRun', () => {
  const dir = 'exports/agents/20261101-20261130/'
  const blobs = (): Fake[] => [
    { name: `${dir}old/part_0_0001.csv`, body: fx('ea-actual-cost.csv'), lastModified: 'Wed, 04 Nov 2026 06:00:00 GMT' },
    { name: `${dir}old/manifest.json`, body: manifest('old', '2026-11-04T06:00:00Z', `${dir}old/part_0_0001.csv`), lastModified: 'Wed, 04 Nov 2026 06:01:00 GMT' },
    { name: `${dir}new/part_0_0001.csv`, body: gzipSync(fx('ea-actual-cost.csv') + fx('mca-actual-cost.csv').split('\n').slice(1).join('\n')), lastModified: 'Thu, 05 Nov 2026 06:00:00 GMT' },
    { name: `${dir}new/manifest.json`, body: manifest('new', null, `${dir}new/part_0_0001.csv`), lastModified: 'Thu, 05 Nov 2026 06:01:00 GMT' },
    { name: `${dir}partial/part_0_0001.csv`, body: 'x', lastModified: 'Fri, 06 Nov 2026 06:00:00 GMT' },
  ]

  it('picks the latest run that has a manifest, using Last-Modified when the manifest has no time', async () => {
    const out = await discoverRuns(fakeReader(blobs()), 'exports/agents')
    expect(out.kind).toBe('ok')
    const runs = (out as { value: ExportRun[] }).value
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ runId: 'new', runAt: '2026-11-05T06:01:00.000Z', monthFrom: '2026-11-01', monthTo: '2026-11-30' })
    expect(runs[0]!.partNames).toEqual([`${dir}new/part_0_0001.csv`])
  })

  it('finds nothing when no export has run', async () => {
    expect(await discoverRuns(fakeReader([]), 'exports/agents')).toEqual({ kind: 'ok', value: [] })
  })

  it('aggregates per day, Foundry resource and agent name, reads gzip, and counts malformed rows', async () => {
    const reader = fakeReader(blobs())
    const [run] = ((await discoverRuns(reader, 'exports/agents')) as { value: ExportRun[] }).value
    const out = await aggregateRun(reader, run!)
    expect(out.kind).toBe('ok')
    const v = (out as { value: RunAggregate }).value
    const acct1 = '/subscriptions/s1/resourcegroups/rg/providers/microsoft.cognitiveservices/accounts/acct-one'
    const acct2 = '/subscriptions/s1/resourcegroups/rg/providers/microsoft.cognitiveservices/accounts/acct-two'
    expect(v.rows).toEqual([
      { day: '2026-11-01', foundryResource: acct1, name: 'triage', costUsd: '2.000000', costBilling: '2.000000', billingCurrency: 'USD' },
      { day: '2026-11-01', foundryResource: acct2, name: 'triage', costUsd: '4.000000', costBilling: '4.000000', billingCurrency: 'USD' },
      { day: '2026-11-02', foundryResource: acct1, name: 'triage', costUsd: '2.000000', costBilling: '2.000000', billingCurrency: 'USD' },
      { day: '2026-11-03', foundryResource: acct1, name: 'summariser', costUsd: null, costBilling: '1.500000', billingCurrency: 'EUR' },
      { day: '2026-11-03', foundryResource: acct1, name: 'triage', costUsd: '3.000000', costBilling: '3.000000', billingCurrency: 'USD' },
    ])
    expect(v.malformedRows).toBe(2)
    expect(v.firstMalformedDay).toBe('2026-11-01')
    expect(v.rowsTagged).toBe(6)
  })

  it('refuses parquet and a missing column', async () => {
    const reader = fakeReader([{ name: 'p.csv', body: 'Date,Tags\n1,2\n', lastModified: '' }])
    const base: ExportRun = { monthFrom: '2026-11-01', monthTo: '2026-11-30', exportFolder: '', runDir: '', runId: 'r', runAt: null, windowEnd: null, partNames: ['p.csv'], fileFormat: 'Csv' }
    expect(await aggregateRun(reader, { ...base, fileFormat: 'Parquet' })).toEqual({ kind: 'schema', detail: 'export format must be CSV' })
    expect(await aggregateRun(reader, base)).toMatchObject({ kind: 'schema', detail: expect.stringContaining('ResourceId') })
  })
})

describe('timestamps with an offset', () => {
  it('converts an instant to its UTC day and leaves plain dates alone', () => {
    expect(parseExportDate('2026-11-01T23:30:00-05:00')).toBe('2026-11-02')
    expect(parseExportDate('2026-11-02T00:30:00+02:00')).toBe('2026-11-01')
    expect(parseExportDate('2026-11-01T10:00:00Z')).toBe('2026-11-01')
    expect(parseExportDate('2026-11-01 23:30:00+0000')).toBe('2026-11-01')
    expect(parseExportDate('2026-11-01T23:30:00')).toBe('2026-11-01')
    expect(parseExportDate('2026-11-01')).toBe('2026-11-01')
    expect(parseExportDate('2026-02-31T10:00:00Z')).toBeNull()
  })
})

describe('precision', () => {
  const head = 'Date,ResourceId,Tags,CostInBillingCurrency,CostInUsd,BillingCurrency\n'
  const res = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/x'
  const line = (cost: string) => `2026-11-02,${res},"{""agent.name"":""a""}",${cost},${cost},USD\n`
  const base: ExportRun = { monthFrom: '2026-11-01', monthTo: '2026-11-30', exportFolder: '', runDir: '', runId: 'r', runAt: null, windowEnd: null, partNames: ['p.csv'], fileFormat: 'Csv' }

  it('reads decimals exactly and rounds once, half away from zero', () => {
    expect(toScaled('0.1')).toEqual({ kind: 'ok', value: SC / 10n })
    expect(toScaled('1e-7')).toEqual({ kind: 'ok', value: SC / 10_000_000n })
    expect(toScaled('abc')).toEqual({ kind: 'bad' })
    expect(toScaled(' ')).toEqual({ kind: 'none' })
    expect(formatMicro(500_000_000_000n)).toBe('0.000001')
    expect(formatMicro(499_999_999_999n)).toBe('0.000000')
    expect(formatMicro(-1_500_000_000_000n)).toBe('-0.000002')
  })

  it('sums sub-micro charges before rounding the day', async () => {
    const reader = fakeReader([{ name: 'p.csv', body: head + line('0.0000004') + line('0.0000004') + line('0.0000004'), lastModified: '' }])
    const out = await aggregateRun(reader, base)
    expect(out.kind).toBe('ok')
    expect((out as { value: RunAggregate }).value.rows[0]).toMatchObject({ costUsd: '0.000001', costBilling: '0.000001' })
  })
})

describe('gzip detection', () => {
  const head = 'Date,ResourceId,Tags,CostInUsd,BillingCurrency\n'
  const res = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/x'
  const csv = head + `2026-11-02,${res},"{""agent.name"":""a""}",2,USD\n`
  const base: ExportRun = { monthFrom: '2026-11-01', monthTo: '2026-11-30', exportFolder: '', runDir: '', runId: 'r', runAt: null, windowEnd: null, partNames: ['p.csv'], fileFormat: 'Csv' }
  const oneByteReader = (data: Buffer): BlobReader => ({
    ...fakeReader([]),
    async get() {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (const b of data) c.enqueue(Uint8Array.of(b))
          c.close()
        },
      })
      return { kind: 'ok', value: { body, contentLength: data.length } }
    },
  })

  it('reads a gzip body that arrives one byte at a time', async () => {
    const out = await aggregateRun(oneByteReader(gzipSync(csv)), base)
    expect(out.kind).toBe('ok')
    expect((out as { value: RunAggregate }).value.rows).toHaveLength(1)
  })

  it('reads a plain body that arrives one byte at a time', async () => {
    const out = await aggregateRun(oneByteReader(Buffer.from(csv)), base)
    expect((out as { value: RunAggregate }).value.rows).toHaveLength(1)
  })
})

describe('USD-only rows', () => {
  const month = { from: '2026-11-01', to: '2026-11-30' }
  const res = '/subscriptions/s/providers/Microsoft.CognitiveServices/accounts/x'
  const tags = '{"agent.name":"a"}'
  const read = (header: string[], cells: string[]) => {
    const c = resolveColumns(header)
    if (!c.ok) throw new Error('columns')
    return readCostRow(c.index, cells, month)
  }

  it('accepts a valid USD figure when the currency column says another currency and there is no billing amount column', () => {
    expect(read(['Date', 'ResourceId', 'Tags', 'CostInUsd', 'BillingCurrency'], ['2026-11-02', res, tags, '3', 'EUR'])).toMatchObject({ kind: 'agent', usd: 3n * SC, billing: 3n * SC, currency: 'USD' })
  })

  it('accepts a valid USD figure when the billing amount is empty', () => {
    expect(read(['Date', 'ResourceId', 'Tags', 'CostInBillingCurrency', 'CostInUsd', 'BillingCurrency'], ['2026-11-02', res, tags, '', '3', 'EUR'])).toMatchObject({ kind: 'agent', usd: 3n * SC, currency: 'USD' })
  })
})

describe('time budget', () => {
  it('stops inside the row loop and reports it', async () => {
    const res = '/subscriptions/s/providers/Microsoft.CognitiveServices/accounts/x'
    const csv = 'Date,ResourceId,Tags,CostInUsd,BillingCurrency\n' + `2026-11-02,${res},"{""agent.name"":""a""}",2,USD\n`.repeat(50)
    const reader = fakeReader([{ name: 'p.csv', body: csv, lastModified: '' }])
    const base: ExportRun = { monthFrom: '2026-11-01', monthTo: '2026-11-30', exportFolder: '', runDir: '', runId: 'r', runAt: null, windowEnd: null, partNames: ['p.csv'], fileFormat: 'Csv' }
    let seen = 0
    const out = await aggregateRun(reader, base, { stop: () => ++seen > 10 })
    expect(out).toEqual({ kind: 'deadline' })
    expect(seen).toBe(11)
    const month = await aggregateMonth(reader, groupMonths([base])[0]!, { stop: () => true })
    expect(month).toEqual({ kind: 'deadline' })
  })
})

describe('manifest parts', () => {
  const dir = 'exports/agents/20261101-20261130/'
  const csv = 'Date,ResourceId,Tags,CostInUsd,BillingCurrency\n'
  const twoPartManifest = (runId: string, submitted: string) =>
    JSON.stringify({
      blobs: [{ blobName: `${dir}${runId}/part_0_0001.csv` }, { blobName: `${dir}${runId}/part_0_0002.csv` }],
      runInfo: { runId, submittedTime: submitted, endDate: '2026-11-30T00:00:00Z' },
    })
  const complete = (): Fake[] => [
    { name: `${dir}r1/part_0_0001.csv`, body: csv, lastModified: 'Wed, 04 Nov 2026 06:00:00 GMT' },
    { name: `${dir}r1/part_0_0002.csv`, body: csv, lastModified: 'Wed, 04 Nov 2026 06:00:00 GMT' },
    { name: `${dir}r1/manifest.json`, body: twoPartManifest('r1', '2026-11-04T06:00:00Z'), lastModified: 'Wed, 04 Nov 2026 06:01:00 GMT' },
  ]
  const newer = (): Fake[] => [
    { name: `${dir}r2/part_0_0001.csv`, body: csv, lastModified: 'Thu, 05 Nov 2026 06:00:00 GMT' },
    { name: `${dir}r2/manifest.json`, body: twoPartManifest('r2', '2026-11-05T06:00:00Z'), lastModified: 'Thu, 05 Nov 2026 06:01:00 GMT' },
  ]

  it('ignores a newer run that lacks a declared part and uses the previous complete run, saying so', async () => {
    const out = await discoverRunsWithNotes(fakeReader([...complete(), ...newer()]), 'exports/agents')
    expect(out.kind).toBe('ok')
    const v = (out as { value: { runs: ExportRun[]; notes: string[] } }).value
    expect(v.runs.map((r) => r.runId)).toEqual(['r1'])
    expect(v.runs[0]!.partNames).toHaveLength(2)
    expect(v.notes).toHaveLength(1)
    expect(v.notes[0]).toContain('r2 (1 of 2 files not there)')
    expect(v.notes[0]).toContain('previous complete run r1 is used')
  })

  it('has no run for the month when no complete run exists', async () => {
    const out = await discoverRunsWithNotes(fakeReader(newer()), 'exports/agents')
    const v = (out as { value: { runs: ExportRun[]; notes: string[] } }).value
    expect(v.runs).toEqual([])
    expect(v.notes[0]).toContain('no earlier complete run exists')
  })
})

describe('delivery with several exports', () => {
  const r = (exportFolder: string, monthFrom: string, monthTo: string, runAt: string) => ({ exportFolder, monthFrom, monthTo, runAt, windowEnd: null })
  const oct = (f: string, at: string) => r(f, '2026-10-01', '2026-10-31', at)
  const nov = (f: string, at: string) => r(f, '2026-11-01', '2026-11-30', at)

  it('leaves out an export that has not run within 3 days of the newest run, and names it', () => {
    const d = deliveryOf([nov('a/', '2026-11-20T06:00:00Z'), nov('b/', '2026-11-10T06:00:00Z')])
    expect(d.through).toBe('2026-11-18')
    expect(d.stopped).toEqual([{ exportFolder: 'b/', lastRunDay: '2026-11-10' }])
    expect(deliveryOf([nov('a/', '2026-11-20T06:00:00Z'), nov('b/', '2026-11-17T06:00:00Z')]).stopped).toEqual([])
  })

  it('holds delivery before a month an active export has not run for', () => {
    const runs = [oct('a/', '2026-11-05T06:00:00Z'), nov('a/', '2026-11-05T06:00:00Z'), oct('b/', '2026-11-05T06:00:00Z')]
    expect(deliveryOf(runs).through).toBe('2026-10-31')
    expect(deliveryOf([...runs, nov('b/', '2026-11-05T06:00:00Z')]).through).toBe('2026-11-03')
  })

  it('does not expect an export to cover a month before its first run', () => {
    expect(deliveryOf([oct('a/', '2026-11-05T06:00:00Z'), nov('a/', '2026-11-05T06:00:00Z'), nov('b/', '2026-11-05T06:00:00Z')]).through).toBe('2026-11-03')
  })

  it('holds delivery the day before a tagged row that could not be read', () => {
    const runs = [nov('a/', '2026-11-20T06:00:00Z')]
    expect(deliveredThrough(runs, new Map([['2026-11-01', '2026-11-12']]))).toBe('2026-11-11')
    expect(deliveredThrough(runs, new Map([['2026-11-01', '2026-11-01']]))).toBeNull()
    expect(deliveredThrough([oct('a/', '2026-11-20T06:00:00Z'), ...runs], new Map([['2026-11-01', '2026-11-01']]))).toBe('2026-10-31')
  })
})

describe('worker when off', () => {
  it('skips with no database read and no network call', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const db = { execute: vi.fn(), transaction: vi.fn() }
    const out = await runAgentCostPull(db as never, { env: {} })
    expect(out).toEqual({ skipped: 'off' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.execute).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
