// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import type { WorkItemDetail, WorkItemsResponse, WorkItemsReport } from '../../../shared/work/report'
import listHandler from '../../../server/api/v1/me/projects/[code]/work-items.get'
import itemHandler from '../../../server/api/v1/me/projects/[code]/work-items/item.get'
import reportsListHandler from '../../../server/api/v1/reports/project/[code]/work-items.get'
import reportsItemHandler from '../../../server/api/v1/reports/project/[code]/work-items/item.get'
import { grantReportAccess } from '../helpers/report-access'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let devId = ''
let mateId = ''
let outsiderId = ''
let reporterId = ''
let projectId = ''
let otherProjectId = ''
let emptyProjectId = ''
let laterProjectId = ''
let classifiedProjectId = ''
let untaggedOnlyProjectId = ''

const NOW = '2026-12-12T12:00:00.000Z'
const CODE = 'WI-1'
const EMPTY_CODE = 'WI-EMPTY'
const LATER_CODE = 'WI-LATER'
const CLASSIFIED_CODE = 'WI-CLS'
const UNTAGGED_CODE = 'WI-UNT'
const INSTANCE = {
  dev: randomUUID(),
  mate: randomUUID(),
  outsider: randomUUID(),
}

function ev(teammateId: string, code: string, query: string, role = 'developer') {
  const url = `/x?${query}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code }, serverClock: resolveServerClock(new Date(NOW)) },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', cookie: '' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  const session = {
    teammateId,
    email: 'wi@x.test',
    displayName: 'WI',
    role,
    regionId,
    orgPath: 'wi',
    issuedAt: NOW,
  } as unknown as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}

const list = async (who = devId, code = CODE, query = 'month=2026-12') =>
  (await listHandler(ev(who, code, query) as unknown as Parameters<typeof listHandler>[0])) as WorkItemsResponse
const full = async (who = devId, query = 'month=2026-12') => (await list(who, CODE, query)) as WorkItemsReport
const detail = async (item: string, who = devId, code = CODE, query = 'month=2026-12') =>
  (await itemHandler(ev(who, code, `${query}&item=${encodeURIComponent(item)}`) as unknown as Parameters<typeof itemHandler>[0])) as WorkItemDetail

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [r] = await t.db.insert(schema.region).values({ code: 'wi', displayName: 'WI' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'wi', code: 'wi', displayName: 'WI', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = bu!.id
  const mkTeammate = async (oid: string, email: string) => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: oid, email, regionId, orgUnitId }).returning()
    return tm!.id
  }
  devId = await mkTeammate('oid-wi-dev', 'wi.dev@x.test')
  mateId = await mkTeammate('oid-wi-mate', 'wi.mate@x.test')
  outsiderId = await mkTeammate('oid-wi-out', 'wi.out@x.test')
  reporterId = await mkTeammate('oid-wi-rep', 'wi.rep@x.test')
  await grantReportAccess(t.client, reporterId)
  const mkProject = async (code: string, hash: string) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({ code, codeHash: hash, displayName: code, type: 'billable', regionId, costOwningUnitId: orgUnitId })
      .returning()
    return p!.id
  }
  projectId = await mkProject(CODE, 'h-wi-1')
  otherProjectId = await mkProject('WI-2', 'h-wi-2')
  emptyProjectId = await mkProject(EMPTY_CODE, 'h-wi-empty')
  laterProjectId = await mkProject(LATER_CODE, 'h-wi-later')
  classifiedProjectId = await mkProject(CLASSIFIED_CODE, 'h-wi-cls')
  untaggedOnlyProjectId = await mkProject(UNTAGGED_CODE, 'h-wi-unt')
  for (const [pid, teammateId] of [
    [laterProjectId, devId],
    [laterProjectId, mateId],
    [projectId, devId],
    [projectId, mateId],
    [otherProjectId, outsiderId],
    [emptyProjectId, devId],
    [classifiedProjectId, devId],
    [untaggedOnlyProjectId, devId],
  ] as const) {
    await t.db.insert(schema.projectAssignment).values({
      projectId: pid,
      teammateId,
      effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    })
  }
  for (const [instanceId, oid, teammateId, hash] of [
    [INSTANCE.dev, 'oid-wi-dev', devId, 'h-wi-1'],
    [INSTANCE.mate, 'oid-wi-mate', mateId, 'h-wi-1'],
    [INSTANCE.outsider, 'oid-wi-out', outsiderId, 'h-wi-2'],
  ] as const) {
    await t.db.insert(schema.instanceAttestation).values({
      instanceId,
      principalOid: oid,
      teammateId,
      projectCodeHash: hash,
      rawProjectCode: hash === 'h-wi-1' ? CODE : 'WI-2',
      tool: 'claude-code',
      sessionTokenHash: `tok-wi-${instanceId}`,
      tsStart: new Date('2026-11-01T00:00:00Z'),
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
    })
  }

  const spend = (
    who: 'dev' | 'mate' | 'outsider',
    over: {
      at: string
      cost: string
      activity: string | null
      workItem: string | null
      useCase?: string | null
      source?: string | null
      model?: string
      tool?: string
      project?: string
      metadata?: Record<string, unknown>
    },
  ) =>
    t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE[who],
      claudeSessionId: `conv-wi-${who}`,
      teammateId: who === 'dev' ? devId : who === 'mate' ? mateId : outsiderId,
      projectId: over.project ?? projectId,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: over.tool ?? 'claude-code',
      model: over.model ?? 'claude-opus-4-6',
      tokenType: 'output',
      tokens: 1000n,
      costUsd: over.cost,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(over.at),
      ...(over.metadata ? { metadata: over.metadata } : {}),
      sourceRunId: randomUUID(),
      activity: over.activity,
      workItem: over.workItem,
      useCase: over.useCase ?? null,
      workSource: over.source ?? (over.workItem ? 'person' : null),
    })
  await spend('dev', { at: '2026-12-02T10:00:00Z', cost: '40', activity: 'Development', workItem: 'app#1', useCase: 'new feature' })
  await spend('dev', { at: '2026-12-05T10:00:00Z', cost: '20', activity: 'Rework', workItem: 'app#1', source: 'detection', model: 'claude-sonnet-4-6' })
  await spend('dev', { at: '2026-12-08T10:00:00Z', cost: '10', activity: 'Release', workItem: 'app#1', useCase: 'deploy' })
  await spend('dev', { at: '2026-12-09T10:00:00Z', cost: '10', activity: 'Development', workItem: 'app#1', tool: 'copilot-cli', model: 'gpt-5' })
  await spend('dev', { at: '2026-12-03T10:00:00Z', cost: '30', activity: 'Development', workItem: 'app#2' })
  await spend('dev', { at: '2026-12-12T09:00:00Z', cost: '5', activity: 'Development', workItem: 'app#2' })
  await spend('mate', { at: '2026-12-04T10:00:00Z', cost: '15', activity: 'Development', workItem: 'app#3' })
  await spend('dev', { at: '2026-12-06T10:00:00Z', cost: '25', activity: 'Development', workItem: null })
  await spend('outsider', { at: '2026-12-02T10:00:00Z', cost: '99', activity: 'Release', workItem: 'app#2', project: otherProjectId })

  const stretch = (teammateId: string, workItem: string, activity: string, at: string, source = 'person') =>
    t.db.insert(schema.workStretch).values({
      teammateId,
      claudeSessionId: `conv-wi-${teammateId}`,
      activity,
      workItem,
      source,
      tsFrom: new Date(at),
    })
  await stretch(devId, 'app#1', 'Development', '2026-12-02T09:00:00Z')
  await stretch(devId, 'app#1', 'Release', '2026-12-08T09:00:00Z')
  await stretch(devId, 'app#2', 'Development', '2026-12-03T09:00:00Z')
  await stretch(mateId, 'app#3', 'Development', '2026-11-20T09:00:00Z')
  await stretch(outsiderId, 'app#2', 'Release', '2026-12-02T09:00:00Z')
  await t.db.insert(schema.workItemDelivery).values({ teammateId: mateId, workItem: 'app#3', source: 'person' })
  await t.db.insert(schema.workItemDelivery).values({ teammateId: outsiderId, workItem: 'app#2', source: 'person' })
  await stretch(devId, 'app#2', 'Release', '2027-02-01T09:00:00Z')
  await t.db.insert(schema.workItemDelivery).values({ teammateId: devId, workItem: 'app#2', source: 'person', deliveredAt: new Date('2027-02-01T10:00:00Z') })

  await spend('mate', { at: '2026-11-18T10:00:00Z', cost: '12', activity: 'Development', workItem: 'app#4', project: laterProjectId })
  await spend('mate', { at: '2026-11-25T10:00:00Z', cost: '3', activity: 'Release', workItem: 'app#4', project: laterProjectId })
  await spend('dev', { at: '2026-12-10T10:00:00Z', cost: '7', activity: 'Rework', workItem: 'app#4', project: laterProjectId })
  await stretch(mateId, 'app#4', 'Development', '2026-11-18T09:00:00Z')
  await stretch(mateId, 'app#4', 'Release', '2026-11-25T09:00:00Z')
  await stretch(devId, 'app#4', 'Rework', '2026-12-10T09:00:00Z')

  await spend('dev', { at: '2026-12-02T10:00:00Z', cost: '30', activity: 'Development', workItem: null, project: classifiedProjectId, source: 'detection' })
  await spend('dev', { at: '2026-12-03T10:00:00Z', cost: '12', activity: 'Testing', workItem: null, project: classifiedProjectId, source: 'detection' })
  await spend('dev', { at: '2026-12-04T10:00:00Z', cost: '8', activity: null, workItem: null, project: classifiedProjectId })
  await spend('dev', { at: '2026-12-04T10:00:00Z', cost: '9', activity: null, workItem: null, project: untaggedOnlyProjectId })

  const noPrice = { tool: 'codex', model: 'codex-x', cost: '0', metadata: { cost_availability: 'rate-unavailable' } }
  await spend('dev', { at: '2026-09-02T10:00:00Z', cost: '10.999', activity: 'Rework', workItem: 'unp#1' })
  await spend('dev', { at: '2026-09-03T10:00:00Z', activity: 'Release', workItem: 'unp#1', ...noPrice })
  await spend('dev', { at: '2026-09-04T10:00:00Z', cost: '5', activity: 'Development', workItem: 'ok#2' })
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
}, 60_000)

describe('Cost per work item: the project page section (issue 1109)', () => {
  it('a project with no work-item spend returns has_work_items false', async () => {
    expect(await list(devId, EMPTY_CODE)).toEqual({ has_work_items: false })
  })

  it('a project with classified activity but no work item shows one not-tied row, split by activity', async () => {
    const r = (await list(devId, CLASSIFIED_CODE)) as WorkItemsReport
    expect(r.has_work_items).toBe(true)
    expect(r.classified_only).toBe(true)
    expect(r.items).toEqual([])
    expect(r.project_total_usd).toBe('50.00')
    expect(r.not_tied_usd).toBe('50.00')
    expect(r.work_item_total_usd).toBe('0.00')
    expect(r.not_tied_by_activity).toEqual([
      { activity: 'development', cost_usd: '30.00' },
      { activity: 'testing', cost_usd: '12.00' },
      { activity: 'untagged', cost_usd: '8.00' },
    ])
  })

  it('a project whose spend has no activity and no work item still returns has_work_items false', async () => {
    expect(await list(devId, UNTAGGED_CODE)).toEqual({ has_work_items: false })
  })

  it('a project with work items is unchanged: the classified-only row never replaces the items', async () => {
    const r = await full()
    expect(r.classified_only).toBeUndefined()
    expect(r.items.length).toBeGreaterThan(0)
  })

  it('a month with no work-item spend returns has_work_items false', async () => {
    expect(await list(devId, CODE, 'month=2026-10')).toEqual({ has_work_items: false })
  })

  it('a member sees the items, costliest first, with rework share and delivery', async () => {
    const r = await full()
    expect(r.items.map((i) => [i.work_item, i.cost_usd])).toEqual([
      ['app#1', '80.00'],
      ['app#2', '35.00'],
      ['app#3', '15.00'],
    ])
    const one = r.items[0]!
    expect(one.rework_share).toBeCloseTo(0.25, 6)
    expect(one.rework_warn).toBe(true)
    expect(one.delivered).toBe(true)
    expect(r.items[1]!.delivered, 'another project\'s release and delivery mark, and this member\'s release and mark after the window, do not deliver this item').toBe(false)
    expect(r.items[2]!.delivered, 'a delivery mark by a member').toBe(true)
  })

  it('works out the tiles', async () => {
    const { tiles } = await full()
    expect(tiles.delivered_items).toBe(2)
    expect(tiles.median_cost_per_delivered_usd).toBe('47.50')
    expect(tiles.rework_share).toBeCloseTo(20 / 130, 6)
    expect(tiles.rework_warn).toBe(false)
    expect(tiles.started_items, 'app#3 started before the window').toBe(2)
    expect(tiles.started_delivered).toBe(1)
    expect(tiles.completion_rate).toBeCloseTo(0.5, 6)
    expect(tiles.started_not_delivered_usd).toBe('35.00')
    expect(tiles.claude_usd).toBe('120.00')
    expect(tiles.copilot_usd).toBe('10.00')
  })

  it('states no middle cost while a delivered item holds usage with no price', async () => {
    const mark = (gap: boolean) =>
      t.client`UPDATE attribution_record SET metadata = ${gap ? '{"cost_availability":"rate-unavailable"}' : '{}'}::text::jsonb WHERE project_id = ${projectId}::uuid AND work_item = 'app#3'`
    await mark(true)
    try {
      expect((await full()).tiles).toMatchObject({ delivered_items: 2, median_cost_per_delivered_usd: null })
    } finally {
      await mark(false)
    }
  })

  it('not tied to a work item is the project total less the items', async () => {
    const r = await full()
    expect(r.work_item_total_usd).toBe('130.00')
    expect(r.project_total_usd).toBe('155.00')
    expect(r.not_tied_usd).toBe('25.00')
  })

  it('shares the inferred spend and splits use cases by model tier', async () => {
    const r = await full()
    expect(r.inferred_share).toBeCloseTo(20 / 130, 6)
    const feature = r.use_cases.find((u) => u.use_case === 'new feature')!
    expect(feature.activity).toBe('development')
    expect(feature.tiers).toEqual([{ tier: 'frontier', cost_usd: '40.00' }])
    expect(feature.mostly_frontier).toBe(true)
    const rework = r.use_cases.find((u) => u.activity === 'Rework')!
    expect(rework.use_case).toBe('unspecified')
    expect(rework.tiers).toEqual([{ tier: 'workhorse', cost_usd: '20.00' }])
  })

  it('an admin-less outsider who is not a member gets the page\'s 404', async () => {
    await expect(list(outsiderId)).rejects.toMatchObject({
      statusCode: 404,
      data: { type: 'https://tokenscope.example.com/errors/not-found', status: 404 },
    })
    await expect(detail('app#1', outsiderId)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('refuses a malformed window', async () => {
    await expect(list(devId, CODE, 'month=nope')).rejects.toMatchObject({ statusCode: 400 })
  })

  it('opens one item: use cases, harness, model and a weekly trend that leaves out the unsettled day', async () => {
    const d = await detail('app#1')
    expect(d.cost_usd).toBe('80.00')
    expect(d.delivered).toBe(true)
    expect(d.inferred_usd).toBe('20.00')
    expect(d.by_use_case.find((u) => u.use_case === 'new feature')?.cost_usd).toBe('40.00')
    expect(d.by_use_case.find((u) => u.activity === 'Rework')?.use_case).toBe('unspecified')
    expect(d.by_harness.map((h) => h.harness)).toContain('Copilot')
    expect(d.by_model.find((m) => m.model === 'claude-opus-4-6')?.tier).toBe('frontier')
    expect(d.settled_through).toBe('2026-12-11')
    expect(d.weeks).toEqual([
      { week: '2026-11-30', cost_usd: '60.00', partial: false },
      { week: '2026-12-07', cost_usd: '20.00', partial: true },
    ])
    const two = await detail('app#2')
    expect(two.weeks).toEqual([
      { week: '2026-11-30', cost_usd: '30.00', partial: false },
      { week: '2026-12-07', cost_usd: '0.00', partial: true },
    ])
  })

  it('a report-grant viewer reads the same section through the reports routes; one without a grant is refused', async () => {
    const asReporter = (query: string) => ev(reporterId, CODE, query)
    const viaReports = (await reportsListHandler(asReporter('month=2026-12') as never)) as WorkItemsReport
    const member = await full()
    expect(viaReports.items.map((i) => [i.work_item, i.cost_usd, i.delivered])).toEqual(member.items.map((i) => [i.work_item, i.cost_usd, i.delivered]))
    const one = (await reportsItemHandler(asReporter('month=2026-12&item=app%231') as never)) as WorkItemDetail
    expect(one.cost_usd).toBe('80.00')
    await expect(reportsListHandler(ev(outsiderId, CODE, 'month=2026-12') as never)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('an item released by one person last month and reworked by another this month still reads delivered, not newly started', async () => {
    const r = (await list(devId, LATER_CODE)) as WorkItemsReport
    expect(r.items.map((i) => [i.work_item, i.cost_usd, i.delivered])).toEqual([['app#4', '7.00', true]])
    expect(r.tiles.started_items).toBe(0)
    const d = await detail('app#4', devId, LATER_CODE)
    expect(d.delivered).toBe(true)
  })

  it('the item costs never add up to more than the total shown beside them', async () => {
    const r = await full()
    const items = r.items.reduce((sum, i) => sum + Number(i.cost_usd), 0)
    expect(items).toBeLessThanOrEqual(Number(r.project_total_usd) + 0.005)
  })

  it('an item with usage that has no price is a floor: rounded down, with no share, no rework warning and no weeks', async () => {
    const r = await full(devId, 'month=2026-09')
    expect(r.items.find((i) => i.work_item === 'unp#1')).toMatchObject({ cost_usd: '10.99', unpriced: true, rework_share: null, rework_warn: false })
    expect(r.items.find((i) => i.work_item === 'ok#2')).toMatchObject({ cost_usd: '5.00', rework_share: 0 })
    expect(r.items.find((i) => i.work_item === 'ok#2')).not.toHaveProperty('unpriced')
    expect(r).toMatchObject({ unpriced: true, work_item_total_usd: '15.99', inferred_share: null })
    expect(r.tiles).toMatchObject({ unpriced: true, rework_share: null, rework_warn: false })
    const release = r.use_cases.find((u) => u.activity === 'release')
    expect(release).toMatchObject({ unpriced: true, frontier_share: null, mostly_frontier: false })
    const d = await detail('unp#1', devId, CODE, 'month=2026-09')
    expect(d).toMatchObject({ unpriced: true, cost_usd: '10.99', weeks: [] })
  })

  it('an unknown item is a 404', async () => {
    await expect(detail('nope#9')).rejects.toMatchObject({ statusCode: 404 })
  })
})
