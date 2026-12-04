import { describe, it, expect } from 'vitest'
import { aggregateMonth, deliveredThrough, discoverRuns, groupMonths, monthRunId, type ExportRun, type MonthAggregate } from '../../../server/agent-cost/export-read'
import type { BlobReader } from '../../../server/agent-cost/blob'

interface Fake {
  name: string
  body: string
  lastModified: string
}

function fakeReader(blobs: Fake[]): BlobReader {
  return {
    async list(prefix) {
      const under = blobs.filter((b) => b.name.startsWith(prefix))
      return { kind: 'ok', value: { blobs: under.map((b) => ({ name: b.name, lastModified: b.lastModified, size: b.body.length })), prefixes: [] } }
    },
    async get(name) {
      const b = blobs.find((x) => x.name === name)
      if (!b) return { kind: 'missing', status: 404, detail: 'not found' }
      return { kind: 'ok', value: { body: new Response(b.body).body!, contentLength: b.body.length } }
    },
    async getText(name) {
      const b = blobs.find((x) => x.name === name)
      return b ? { kind: 'ok', value: b.body } : { kind: 'missing', status: 404, detail: 'not found' }
    },
  }
}

const header = 'Date,ResourceId,Tags,CostInBillingCurrency,CostInUsd,BillingCurrency\n'
const acct = (n: string) => `/subscriptions/${n}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct-${n}`
const row = (day: string, res: string, name: string, cost: string) => `${day},${res},"{""agent.name"":""${name}""}",${cost},${cost},USD\n`

function exportBlobs(folder: string, runId: string, csv: string, modified: string): Fake[] {
  const d = `exports/${folder}/20261101-20261130/${runId}/`
  const manifest = JSON.stringify({ blobs: [{ blobName: `${d}part_0_0001.csv` }], runInfo: { runId, submittedTime: new Date(modified).toISOString() } })
  return [
    { name: `${d}part_0_0001.csv`, body: csv, lastModified: modified },
    { name: `${d}manifest.json`, body: manifest, lastModified: modified },
  ]
}

async function find(blobs: Fake[]) {
  const reader = fakeReader(blobs)
  const found = await discoverRuns(reader, 'exports')
  if (found.kind !== 'ok') throw new Error('discovery failed')
  return { reader, runs: found.value }
}

async function month(reader: BlobReader, runs: ExportRun[]): Promise<MonthAggregate> {
  const out = await aggregateMonth(reader, groupMonths(runs)[0]!)
  if (out.kind !== 'ok') throw new Error('aggregate failed')
  return out.value
}

describe('several exports in one directory', () => {
  it('finds the latest run per export and month', async () => {
    const { runs } = await find([
      ...exportBlobs('sub-a', 'a1', header + row('2026-11-01', acct('a'), 'x', '1'), 'Wed, 04 Nov 2026 06:00:00 GMT'),
      ...exportBlobs('sub-a', 'a2', header + row('2026-11-01', acct('a'), 'x', '1'), 'Thu, 05 Nov 2026 06:00:00 GMT'),
      ...exportBlobs('sub-b', 'b1', header + row('2026-11-01', acct('b'), 'x', '1'), 'Wed, 04 Nov 2026 06:00:00 GMT'),
    ])
    expect(runs.map((r) => [r.exportFolder, r.runId])).toEqual([
      ['exports/sub-a/', 'a2'],
      ['exports/sub-b/', 'b1'],
    ])
    expect(groupMonths(runs)).toHaveLength(1)
    expect(monthRunId(groupMonths(runs)[0]!)).toBe('a2+b1')
  })

  it('sums two exports over different resources', async () => {
    const { reader, runs } = await find([
      ...exportBlobs('sub-a', 'a1', header + row('2026-11-01', acct('a'), 'x', '1.5') + row('2026-11-02', acct('a'), 'x', '1'), 'Thu, 05 Nov 2026 06:00:00 GMT'),
      ...exportBlobs('sub-b', 'b1', header + row('2026-11-01', acct('b'), 'x', '2'), 'Thu, 05 Nov 2026 07:00:00 GMT'),
    ])
    const v = await month(reader, runs)
    expect(v.rows.map((r) => [r.day, r.foundryResource.split('/').pop(), r.costUsd])).toEqual([
      ['2026-11-01', 'acct-a', '1.500000'],
      ['2026-11-01', 'acct-b', '2.000000'],
      ['2026-11-02', 'acct-a', '1.000000'],
    ])
    expect(v.duplicateScopeRows).toBe(0)
  })

  it('counts a charge once when two exports cover the same resource', async () => {
    const { reader, runs } = await find([
      ...exportBlobs('sub-a', 'a1', header + row('2026-11-01', acct('a'), 'x', '1.5'), 'Thu, 05 Nov 2026 06:00:00 GMT'),
      ...exportBlobs('rg-a', 'g1', header + row('2026-11-01', acct('a'), 'x', '1.5') + row('2026-11-02', acct('a'), 'x', '2'), 'Thu, 05 Nov 2026 07:00:00 GMT'),
    ])
    const v = await month(reader, runs)
    expect(v.rows.map((r) => [r.day, r.costUsd])).toEqual([
      ['2026-11-01', '1.500000'],
      ['2026-11-02', '2.000000'],
    ])
    expect(v.duplicateScopeRows).toBe(1)
  })

  it('delivers a month only as far as its least delivered export', async () => {
    const { runs } = await find([
      ...exportBlobs('sub-a', 'a1', header + row('2026-11-01', acct('a'), 'x', '1'), 'Sat, 07 Nov 2026 06:00:00 GMT'),
      ...exportBlobs('sub-b', 'b1', header + row('2026-11-01', acct('b'), 'x', '1'), 'Thu, 05 Nov 2026 06:00:00 GMT'),
    ])
    expect(deliveredThrough(runs)).toBe('2026-11-03')
  })

  it('keeps the value from the export whose run is latest, whatever the folder order', async () => {
    const { reader, runs } = await find([
      ...exportBlobs('sub-a', 'a1', header + row('2026-11-01', acct('a'), 'x', '1'), 'Thu, 05 Nov 2026 06:00:00 GMT'),
      ...exportBlobs('sub-b', 'b1', header + row('2026-11-01', acct('a'), 'x', '1.25'), 'Fri, 06 Nov 2026 06:00:00 GMT'),
    ])
    const v = await month(reader, runs)
    expect(v.rows.map((r) => r.costUsd)).toEqual(['1.250000'])
    expect(v.duplicateScopeRows).toBe(1)
    const flipped = await find([
      ...exportBlobs('sub-a', 'a1', header + row('2026-11-01', acct('a'), 'x', '1'), 'Fri, 06 Nov 2026 06:00:00 GMT'),
      ...exportBlobs('sub-b', 'b1', header + row('2026-11-01', acct('a'), 'x', '1.25'), 'Thu, 05 Nov 2026 06:00:00 GMT'),
    ])
    expect((await month(flipped.reader, flipped.runs)).rows.map((r) => r.costUsd)).toEqual(['1.000000'])
  })
})
