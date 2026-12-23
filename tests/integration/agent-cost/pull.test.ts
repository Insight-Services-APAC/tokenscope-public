// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runAgentCostPull } from '../../../server/workers/agent-cost-pull'
import { createBlobReader } from '../../../server/agent-cost/blob'

const fx = (n: string) => readFileSync(resolve(import.meta.dirname, '../../fixtures/agent-cost', n), 'utf8')
const clean = (csv: string) => csv.split('\n').filter((l) => !/bad-/.test(l)).join('\n')
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
const DIR = 'exports/agents/20261101-20261130/'

interface Blob {
  body: string
  lastModified: string
  gone?: boolean
}
let t: TestDb
let server: Server
let blobs: Map<string, Blob>
let status = 200
let env: NodeJS.ProcessEnv

const manifest = (runId: string, submitted: string, part: string) =>
  JSON.stringify({ blobs: [{ blobName: part }], deliveryConfig: { fileFormat: 'Csv' }, runInfo: { runId, submittedTime: submitted, endDate: '2026-11-30T00:00:00Z' } })

const putRun = (runId: string, submitted: string, csv: string, lastModified: string, dir = DIR) => {
  const part = `${dir}${runId}/part_0_0001.csv`
  blobs.set(part, { body: csv, lastModified })
  blobs.set(`${dir}${runId}/manifest.json`, { body: manifest(runId, submitted, part), lastModified })
}

beforeAll(async () => {
  t = await startTestDb()
  server = createServer((req, res) => {
    if (status !== 200) {
      res.writeHead(status, { 'x-ms-error-code': status === 404 ? 'ContainerNotFound' : 'X' })
      return res.end()
    }
    const u = new URL(req.url!, 'http://x')
    if (u.searchParams.get('comp') === 'list') {
      const prefix = u.searchParams.get('prefix') ?? ''
      const delimiter = u.searchParams.get('delimiter')
      const names = [...blobs.keys()].filter((n) => n.startsWith(prefix)).sort()
      const prefixes = new Set<string>()
      let items = ''
      for (const n of names) {
        const rest = n.slice(prefix.length)
        const i = delimiter ? rest.indexOf(delimiter) : -1
        if (i >= 0) prefixes.add(prefix + rest.slice(0, i + 1))
        else items += `<Blob><Name>${esc(n)}</Name><Properties><Last-Modified>${blobs.get(n)!.lastModified}</Last-Modified><Content-Length>${blobs.get(n)!.body.length}</Content-Length></Properties></Blob>`
      }
      const p = [...prefixes].map((x) => `<BlobPrefix><Name>${esc(x)}</Name></BlobPrefix>`).join('')
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><EnumerationResults><Blobs>${items}${p}</Blobs><NextMarker /></EnumerationResults>`)
    }
    const b = blobs.get(decodeURIComponent(u.pathname.replace(/^\/agent-exports\//, '')))
    if (!b || b.gone) {
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200)
    res.end(b.body)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  env = { NUXT_AGENT_COST_EXPORT_CONTAINER_URL: `http://127.0.0.1:${port}/agent-exports`, NUXT_AGENT_COST_EXPORT_PATH: 'exports/agents' }
}, 180_000)

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  blobs = new Map()
  status = 200
  await t.client`DELETE FROM agent_cost_day`
  await t.client`DELETE FROM agent WHERE kind = 'foundry'`
  await t.client`DELETE FROM agent_cost_read_status`
  await t.client`DELETE FROM agent_cost_month_read`
})

const run = () => runAgentCostPull(t.db as never, { env })
const days = () =>
  t.client<{ name: string; res: string; day: string; usd: string | null; run_id: string }[]>`
    SELECT a.name, a.foundry_resource AS res, d.day::text AS day, d.cost_usd::text AS usd, d.run_id
      FROM agent_cost_day d JOIN agent a ON a.id = d.agent_id ORDER BY a.foundry_resource, a.name, d.day`
const statusRow = async () => (await t.client`SELECT delivered_through::text AS dt, first_tagged_day::text AS ft, last_outcome, last_detail, retry_after FROM agent_cost_read_status`)[0]!

describe('agent cost pull', () => {
  it('writes agents and days from the latest run, one agent per Foundry resource', async () => {
    putRun('run-0001', '2026-11-05T06:00:00Z', fx('ea-actual-cost.csv'), 'Thu, 05 Nov 2026 06:01:00 GMT')
    const r = await run()
    expect(r).toMatchObject({ outcome: 'ok', monthsRead: 1, dayRows: 3, malformedRows: 2, deliveredThrough: null })
    const rows = await days()
    expect(rows.map((x) => [x.name, x.res.split('/').pop(), x.day, x.usd])).toEqual([
      ['triage', 'acct-one', '2026-11-01', '2.000000'],
      ['triage', 'acct-one', '2026-11-02', '2.000000'],
      ['triage', 'acct-two', '2026-11-01', '4.000000'],
    ])
    expect(await t.client`SELECT 1 FROM agent WHERE kind = 'foundry' AND name = 'triage'`).toHaveLength(2)
    expect(await statusRow()).toMatchObject({ dt: null, ft: '2026-11-01', last_outcome: 'ok' })
    expect((await statusRow()).last_detail).toMatch(/2 tagged export rows .* held before 2026-11-01/)
    expect(await t.client`SELECT month::text AS month, run_key, malformed_tagged_rows AS n, first_malformed_day::text AS d FROM agent_cost_month_read`).toMatchObject([
      { month: '2026-11-01', run_key: 'run-0001', n: 2, d: '2026-11-01' },
    ])
  })

  it('keeps the unreadable-rows warning and the hold on a later unchanged read', async () => {
    putRun('run-0001', '2026-11-05T06:00:00Z', fx('ea-actual-cost.csv'), 'Thu, 05 Nov 2026 06:01:00 GMT')
    await run()
    const again = await run()
    expect(again).toMatchObject({ monthsRead: 0, monthsUnchanged: 1, deliveredThrough: null })
    expect(again.detail).toMatch(/2 tagged export rows/)
  })

  it('holds delivery the day before a readable-day row that could not be read', async () => {
    const head = 'Date,ResourceId,Tags,CostInBillingCurrency,CostInUsd,BillingCurrency\n'
    const res = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct-a'
    const csv = head + `2026-11-01,${res},"{""agent.name"":""a""}",1,1,USD\n` + `2026-11-04,${res},"{""agent.name"":""a""}",oops,1,USD\n`
    putRun('run-0001', '2026-11-20T06:00:00Z', csv, 'Fri, 20 Nov 2026 06:01:00 GMT')
    expect(await run()).toMatchObject({ deliveredThrough: '2026-11-03', malformedRows: 1 })
    expect((await statusRow()).dt).toBe('2026-11-03')
  })

  it('replaces the month when a newer run arrives, and is idempotent on a re-run', async () => {
    putRun('run-0001', '2026-11-05T06:00:00Z', clean(fx('ea-actual-cost.csv')), 'Thu, 05 Nov 2026 06:01:00 GMT')
    await run()
    putRun('run-0002', '2026-11-06T06:00:00Z', clean(fx('ea-actual-cost.csv')) + fx('mca-actual-cost.csv').split('\n').slice(1).join('\n'), 'Fri, 06 Nov 2026 06:01:00 GMT')
    const second = await run()
    expect(second).toMatchObject({ monthsRead: 1, deliveredThrough: '2026-11-04' })
    const rows = await days()
    expect(rows.every((x) => x.run_id === 'run-0002')).toBe(true)
    expect(rows).toHaveLength(5)
    expect(rows.find((x) => x.name === 'summariser')!.usd).toBeNull()

    const before = JSON.stringify(rows)
    const third = await run()
    expect(third).toMatchObject({ monthsRead: 0, monthsUnchanged: 1, dayRows: 0 })
    expect(JSON.stringify(await days())).toBe(before)
    expect(await t.client`SELECT 1 FROM agent WHERE kind = 'foundry'`).toHaveLength(3)
  })

  it('never touches a manual agent with the same name', async () => {
    const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('pull-manual', 'Pull manual') RETURNING id::text AS id`
    const [m] = await t.client`INSERT INTO agent (kind, name, region_id) VALUES ('copilot-studio', 'triage', ${r!.id}::uuid) RETURNING id`
    putRun('run-0001', '2026-11-05T06:00:00Z', fx('ea-actual-cost.csv'), 'Thu, 05 Nov 2026 06:01:00 GMT')
    await run()
    expect(await t.client`SELECT 1 FROM agent WHERE id = ${m!.id} AND first_seen IS NULL`).toHaveLength(1)
    expect(await t.client`SELECT 1 FROM agent_cost_day WHERE agent_id = ${m!.id}`).toHaveLength(0)
    await t.client`DELETE FROM agent WHERE id = ${m!.id}`
    await t.client`DELETE FROM region WHERE id = ${r!.id}::uuid`
  })

  it('says nothing is delivered when no run exists yet', async () => {
    const r = await run()
    expect(r).toMatchObject({ outcome: 'ok', monthsFound: 0, deliveredThrough: null })
    expect(await statusRow()).toMatchObject({ dt: null, last_outcome: 'ok' })
  })

  it('records a missing container and a refused read, and waits after throttling', async () => {
    status = 404
    expect(await run()).toMatchObject({ outcome: 'missing' })
    status = 403
    const denied = await run()
    expect(denied).toMatchObject({ outcome: 'denied' })
    expect(denied.detail).toContain('Grant read on the container')
    status = 429
    expect(await run()).toMatchObject({ outcome: 'throttled', stoppedBy: 'throttled' })
    expect((await statusRow()).retry_after).not.toBeNull()
    status = 200
    expect(await run()).toEqual({ skipped: 'waiting-retry-after' })
  })

  it('reports a parquet export as a schema problem and writes nothing', async () => {
    const part = `${DIR}run-0001/part_0_0001.parquet`
    blobs.set(part, { body: 'PAR1', lastModified: 'Thu, 05 Nov 2026 06:00:00 GMT' })
    blobs.set(`${DIR}run-0001/manifest.json`, { body: manifest('run-0001', '2026-11-05T06:00:00Z', part), lastModified: 'Thu, 05 Nov 2026 06:01:00 GMT' })
    const r = await run()
    expect(r).toMatchObject({ outcome: 'schema', detail: 'export format must be CSV' })
    expect(await days()).toHaveLength(0)
  })

  it('one month whose files are bad is passed over: the other month is read, and the run says so', async () => {
    const bad = `exports/agents/20261201-20261231/run-0009/part_0_0001.parquet`
    blobs.set(bad, { body: 'PAR1', lastModified: 'Sat, 05 Dec 2026 06:00:00 GMT' })
    blobs.set('exports/agents/20261201-20261231/run-0009/manifest.json', { body: manifest('run-0009', '2026-12-05T06:00:00Z', bad), lastModified: 'Sat, 05 Dec 2026 06:01:00 GMT' })
    putRun('run-0001', '2026-11-05T06:00:00Z', clean(fx('ea-actual-cost.csv')), 'Thu, 05 Nov 2026 06:01:00 GMT')
    const r = await run()
    expect(r).toMatchObject({ outcome: 'schema', detail: 'export format must be CSV', monthsFound: 2, monthsRead: 1 })
    expect((await days()).length).toBeGreaterThan(0)
  })

  it('an export file removed between the listing and its read is a fault of that month only: the other month is read', async () => {
    const gone = 'exports/agents/20261201-20261231/run-0009/part_0_0001.csv'
    blobs.set(gone, { body: 'x', lastModified: 'Sat, 05 Dec 2026 06:00:00 GMT', gone: true })
    blobs.set('exports/agents/20261201-20261231/run-0009/manifest.json', { body: manifest('run-0009', '2026-12-05T06:00:00Z', gone), lastModified: 'Sat, 05 Dec 2026 06:01:00 GMT' })
    putRun('run-0001', '2026-11-05T06:00:00Z', clean(fx('ea-actual-cost.csv')), 'Thu, 05 Nov 2026 06:01:00 GMT')
    const r = await run()
    expect(r).toMatchObject({ outcome: 'failed', monthsFound: 2, monthsRead: 1 })
    expect(r.detail).toContain('a file of the export from 2026-12-01 was not found')
  })

  describe('reading a month replaces it', () => {
    const head = 'Date,ResourceId,Tags,CostInBillingCurrency,CostInUsd,BillingCurrency\n'
    const res = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct-a'
    const line = (day: string, name: string, cost: string) => `${day},${res},"{""agent.name"":""${name}""}",${cost},${cost},USD\n`

    it('removes a charge a correction took out, moves the first tagged day, and keeps run ids current', async () => {
      putRun('run-0001', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'a', '1') + line('2026-11-02', 'a', '2') + line('2026-11-02', 'b', '3'), 'Thu, 05 Nov 2026 06:01:00 GMT')
      await run()
      expect(await days()).toHaveLength(3)
      expect((await statusRow()).ft).toBe('2026-11-01')
      putRun('run-0002', '2026-11-06T06:00:00Z', head + line('2026-11-02', 'a', '1.5'), 'Fri, 06 Nov 2026 06:01:00 GMT')
      await run()
      expect((await days()).map((x) => [x.name, x.day, x.usd, x.run_id])).toEqual([['a', '2026-11-02', '1.500000', 'run-0002']])
      expect((await statusRow()).ft).toBe('2026-11-02')
    })

    it('empties a month whose new run has no tagged rows, and does not read it again', async () => {
      putRun('run-0001', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'a', '1'), 'Thu, 05 Nov 2026 06:01:00 GMT')
      await run()
      putRun('run-0002', '2026-11-06T06:00:00Z', head + `2026-11-02,${res},"{""env"":""x""}",9,9,USD\n`, 'Fri, 06 Nov 2026 06:01:00 GMT')
      expect(await run()).toMatchObject({ monthsRead: 1, dayRows: 0 })
      expect(await days()).toHaveLength(0)
      expect(await t.client`SELECT run_key FROM agent_cost_month_read`).toMatchObject([{ run_key: 'run-0002' }])
      expect(await run()).toMatchObject({ monthsRead: 0, monthsUnchanged: 1 })
    })

    it('stores the recomputed delivered-through, so it can move back', async () => {
      const A = 'exports/agents/sub-a/20261101-20261130/'
      const B = 'exports/agents/sub-b/20261101-20261130/'
      putRun('a1', '2026-11-20T06:00:00Z', head + line('2026-11-01', 'a', '1'), 'Fri, 20 Nov 2026 06:01:00 GMT', A)
      expect(await run()).toMatchObject({ deliveredThrough: '2026-11-18' })
      putRun('b1', '2026-11-19T06:00:00Z', head + line('2026-11-02', 'b', '1'), 'Thu, 19 Nov 2026 06:01:00 GMT', B)
      expect(await run()).toMatchObject({ deliveredThrough: '2026-11-17' })
      expect((await statusRow()).dt).toBe('2026-11-17')
    })

    it('writes nothing and reports the deadline when time runs out inside a month', async () => {
      putRun('run-0001', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'a', '1'), 'Thu, 05 Nov 2026 06:01:00 GMT')
      await run()
      const before = JSON.stringify(await days())
      const big = head + Array.from({ length: 50 }, (_, i) => line('2026-11-02', `n${i}`, '1')).join('')
      putRun('run-0002', '2026-11-06T06:00:00Z', big, 'Fri, 06 Nov 2026 06:01:00 GMT')
      let calls = 0
      const now = () => (calls++ < 3 ? 1000 : 10_000_000)
      const reader = createBlobReader(env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL!)
      const r = await runAgentCostPull(t.db as never, { env, now, budgetMs: 5000, reader })
      expect(r).toMatchObject({ stoppedBy: 'deadline', monthsRead: 0 })
      expect(JSON.stringify(await days())).toBe(before)
      expect(await t.client`SELECT run_key FROM agent_cost_month_read`).toMatchObject([{ run_key: 'run-0001' }])
    })

    it('uses the previous complete run when the newest run lacks a declared file, and says so', async () => {
      putRun('run-0001', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'a', '1'), 'Thu, 05 Nov 2026 06:01:00 GMT')
      blobs.set(`${DIR}run-0002/manifest.json`, {
        body: JSON.stringify({
          blobs: [{ blobName: `${DIR}run-0002/part_0_0001.csv` }, { blobName: `${DIR}run-0002/part_0_0002.csv` }],
          runInfo: { runId: 'run-0002', submittedTime: '2026-11-06T06:00:00Z', endDate: '2026-11-30T00:00:00Z' },
        }),
        lastModified: 'Fri, 06 Nov 2026 06:01:00 GMT',
      })
      blobs.set(`${DIR}run-0002/part_0_0001.csv`, { body: head, lastModified: 'Fri, 06 Nov 2026 06:00:00 GMT' })
      const r = await run()
      expect(r.detail).toMatch(/run-0002 \(1 of 2 files not there\) is not complete.*previous complete run run-0001 is used/)
      expect((await days()).map((x) => x.run_id)).toEqual(['run-0001'])
    })
  })

  describe('two exports in one directory', () => {
    const head = 'Date,ResourceId,Tags,CostInBillingCurrency,CostInUsd,BillingCurrency\n'
    const res = (n: string) => `/subscriptions/${n}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct-${n}`
    const line = (day: string, n: string, cost: string) => `${day},${res(n)},"{""agent.name"":""triage""}",${cost},${cost},USD\n`
    const A = 'exports/agents/sub-a/20261101-20261130/'
    const B = 'exports/agents/sub-b/20261101-20261130/'

    it('sums the exports, takes delivered from the slower one and re-reads only when a run changes', async () => {
      putRun('a1', '2026-11-07T06:00:00Z', head + line('2026-11-01', 'a', '1.5'), 'Sat, 07 Nov 2026 06:01:00 GMT', A)
      putRun('b1', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'b', '2'), 'Thu, 05 Nov 2026 06:01:00 GMT', B)
      const first = await run()
      expect(first).toMatchObject({ outcome: 'ok', monthsFound: 1, monthsRead: 1, dayRows: 2, duplicateScopeRows: 0, deliveredThrough: '2026-11-03' })
      expect((await days()).map((x) => [x.res.split('/').pop(), x.usd, x.run_id])).toEqual([
        ['acct-a', '1.500000', 'a1+b1'],
        ['acct-b', '2.000000', 'a1+b1'],
      ])
      expect(await run()).toMatchObject({ monthsRead: 0, monthsUnchanged: 1 })
      putRun('b2', '2026-11-08T06:00:00Z', head + line('2026-11-01', 'b', '2.5'), 'Sun, 08 Nov 2026 06:01:00 GMT', B)
      expect(await run()).toMatchObject({ monthsRead: 1, deliveredThrough: '2026-11-05' })
      expect((await days()).map((x) => x.usd)).toEqual(['1.500000', '2.500000'])
    })

    it('keeps the figure from the export that ran last when two exports overlap', async () => {
      putRun('a1', '2026-11-06T06:00:00Z', head + line('2026-11-01', 'a', '9'), 'Fri, 06 Nov 2026 06:01:00 GMT', A)
      putRun('b1', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'a', '1.5'), 'Thu, 05 Nov 2026 06:01:00 GMT', B)
      await run()
      expect((await days()).map((x) => x.usd)).toEqual(['9.000000'])
    })

    it('stops counting an export that has not run for over 3 days, and names it', async () => {
      putRun('a1', '2026-11-20T06:00:00Z', head + line('2026-11-01', 'a', '1'), 'Fri, 20 Nov 2026 06:01:00 GMT', A)
      putRun('b1', '2026-11-10T06:00:00Z', head + line('2026-11-01', 'b', '1'), 'Tue, 10 Nov 2026 06:01:00 GMT', B)
      const r = await run()
      expect(r.deliveredThrough).toBe('2026-11-18')
      expect(r.detail).toContain('Export sub-b has not run since 2026-11-10; it no longer counts toward delivery.')
    })

    it('counts overlapping exports once and says so', async () => {
      putRun('a1', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'a', '1.5'), 'Thu, 05 Nov 2026 06:01:00 GMT', A)
      putRun('b1', '2026-11-05T06:00:00Z', head + line('2026-11-01', 'a', '1.5') + line('2026-11-02', 'a', '2'), 'Thu, 05 Nov 2026 06:02:00 GMT', B)
      const r = await run()
      expect(r).toMatchObject({ dayRows: 2, duplicateScopeRows: 1 })
      expect(r.detail).toContain('Two exports cover the same resources')
      expect((await days()).map((x) => x.usd)).toEqual(['1.500000', '2.000000'])
    })
  })
})
