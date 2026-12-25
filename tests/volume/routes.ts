import type { VolumeFixture } from '../integration/helpers/volume'
import type { Session } from '../../server/utils/auth'
import { ACTIVITY_EXPORT_MAX } from '../../shared/schemas/activity'

export type GateFamily = 'region' | 'business-units' | 'finance' | 'budget' | 'my-usage' | 'admin-people'

export interface GateRequest {
  session: Session
  query?: Record<string, string>
  params?: Record<string, string>
  method?: 'GET' | 'POST'
  body?: unknown
}

type RouteModule = { default: (event: never) => unknown }

export interface GateRoute {
  id: string
  alertVolume?: true
  // why(invariant): the FinOps reads need a savings snapshot, which the nightly worker writes; the gate writes one row per person for these routes alone and removes it after.
  finopsSnapshot?: true
  // why(invariant): the campaign reads need a campaign, which only FinOps creates; the gate writes an organisation-wide campaign and up to seven with a region, Business Unit, project or reporting-line audience, none with a stored result, for these routes alone and removes them after.
  finopsCampaign?: true
  // why(invariant): a close-out exists only for an ended project and the fixture's projects are running, so the gate ends the heavy person's project for these routes and restores it after.
  endedProject?: true
  family: GateFamily
  page: string
  file: string
  load: () => Promise<RouteModule>
  request: (fx: VolumeFixture) => GateRequest
  env?: Record<string, string>
  // why(invariant): a name is the answer's list of people, for a route whose people carry longer lists of their own; true counts the longest list anywhere.
  peopleList?: true | 'rows'
  exportCeiling?: { rows: number; bytes: number; ms: number }
  timeCeilingMs?: number
  explainReads?: true
  allowSeqScan?: {
    table: string
    read: string
    why: string
  }
  pending?: {
    seqScan?: string
    people?: string
    statements?: string
    time?: string
  }
  statementRatchet?: number
  // why(invariant): a route that counts the month's settled days answers 409 by design on the first UTC day of a month, when none has settled.
  monthToDate?: true
}

export const BILLED_PAGES: Record<string, { base: string; replaced: readonly string[] }> = {
  'reports/region: billed lens': { base: 'reports/region', replaced: ['reports/region/drivers', 'reports/region/reporting-lines'] },
  'reports/business-unit: billed lens': { base: 'reports/business-unit', replaced: ['reports/cost-centres/[ccId]/reporting-lines'] },
  'reports/region: all regions, billed lens': { base: 'reports/region: all regions', replaced: ['reports/region/reporting-lines (all regions)'] },
}

const BILLED_ENV = { NUXT_COPILOT_CHARGEBACK_ENABLED: 'true' }

export const PAGE_FIRST_LOAD: Record<string, { requests: number; statements: number; reads: number }> = {
  // why(perf): the billed copy reads whether any connected GitHub organisation is chargeable (one statement inside an existing read, two reads for the governance context), two reads more on a region or Business Unit page and four on the all-regions and drill pages.
  'reports/region': { requests: 7, statements: 57, reads: 71 },
  'reports/region: people': { requests: 1, statements: 6, reads: 6 },
  // why(perf): each split axis is one drivers read the person asks for by switching the axis, held to the by-person ceiling until CI measures the real counts.
  'reports/region: project type': { requests: 1, statements: 6, reads: 6 },
  'reports/region: kind of work': { requests: 1, statements: 6, reads: 6 },
  'reports/region: all regions, project type': { requests: 1, statements: 6, reads: 6 },
  'reports/region: all regions, kind of work': { requests: 1, statements: 6, reads: 6 },
  // why(perf): the reporting-lines route now reads the grouping's version before its cache key (one statement) and runs its reads in one repeatable-read transaction (one more), so each all-regions page rises by two.
  'reports/region: all regions': { requests: 3, statements: 18, reads: 32 },
  'reports/region: all regions, people': { requests: 1, statements: 5, reads: 5 },
  'reports/region: all regions, billed lens': { requests: 3, statements: 20, reads: 34 },
  'reports/region: billed lens': { requests: 7, statements: 59, reads: 73 },
  'reports/business-unit: billed lens': { requests: 3, statements: 30, reads: 47 },
  'reports/meta': { requests: 1, statements: 3, reads: 3 },
  'reports/export: region people': { requests: 1, statements: 10, reads: 10 },
  'reports/export: all regions people': { requests: 1, statements: 7, reads: 7 },
  // why(perf): the report reads its rollup gate again inside one repeatable-read transaction with its data (the transaction and the gate's two reads), so the page rises by three.
  'reports/teammate': { requests: 1, statements: 14, reads: 16 },
  'reports/teammate: export': { requests: 1, statements: 8, reads: 8 },
  // why(perf): the outlook's batched read carries the budget history behind the budget line's steps, one read more in the same statement here and on the close-out and statement below.
  // why(perf): the project page's model, kind-of-work and tool reads go through the spend read layer, one grouped read each over the same lane, so a page makes a few more statements and names the lane's relations in each, instead of one hand-batched read.
  // why(perf): the spend cube reads the names behind its rows as one statement more, here and on my project, the close-out and the statement.
  'reports/project': { requests: 2, statements: 16, reads: 21 },
  'reports/project: spend lines': { requests: 1, statements: 8, reads: 8 },
  // why(perf): one opened tool row and one opened person row, each read only when it is opened.
  'reports/project: a tool opened': { requests: 1, statements: 7, reads: 8 },
  'me/project: a tool opened': { requests: 1, statements: 5, reads: 6 },
  'me/project: a tool opened, whole life': { requests: 1, statements: 4, reads: 5 },
  'me/project: a person opened': { requests: 1, statements: 6, reads: 6 },
  'reports/business-units': { requests: 1, statements: 9, reads: 9 },
  'reports/business-unit': { requests: 3, statements: 28, reads: 45 },
  // why(perf): the drill loads both Burn splits so switching them is instant, two reads more than before.
  // why(perf): tier exposure reads Codex usage from the usage rollup in its own statement (Codex has no provider rows), one statement and read more.
  'reports/business-unit: people': { requests: 1, statements: 10, reads: 31 },
  'reports/business-unit: more people': { requests: 1, statements: 5, reads: 5 },
  'reports/business-unit: more over soft cap': { requests: 1, statements: 4, reads: 4 },
  'reports/export: business unit people': { requests: 1, statements: 7, reads: 7 },
  'reports/export: business unit drivers people': { requests: 1, statements: 9, reads: 9 },
  // why(perf): the page and its trust check each read the period's Codex usage once when no OpenAI bill was read, so neither calls the picture complete: 2 statements and reads more.
  'reports/finance': { requests: 3, statements: 26, reads: 26 },
  // why(perf): the unit's charged OpenAI bill is one grouped read of its own, one statement and read more.
  'reports/finance: business unit': { requests: 1, statements: 10, reads: 10 },
  'reports/finance: business unit, more people': { requests: 1, statements: 6, reads: 6 },
  // why(perf): the Daily spend chart and its totals now read the spend layer (mix, daily, by-model series and the Copilot surfaces each read the archive floor beside their rows) where they read the aggregate in three reads, and the chart takes a gate of its own: 3 reads more, no statement more.
  'me/usage': { requests: 1, statements: 10, reads: 48 },
  // why(perf): the page's own read of insights and trials, so /me/usage is read only when a tool is opened.
  'me/insights': { requests: 1, statements: 2, reads: 6 },
  'me/usage: whole seed range': { requests: 1, statements: 10, reads: 45 },
  // why(perf): one opened tool row, read only when it is opened.
  'me/usage: a tool opened': { requests: 1, statements: 7, reads: 11 },
  // why(perf): the owner's cards for the seed's whole range: 12 reads and the request's setting statement, counted from the route.
  'me/cost-centres: whole seed range': { requests: 1, statements: 13, reads: 13 },
  // why(perf): Home waits for two reads, its own and the month, and makes today's live copy once, so its gated readers stop each reading the view; the rest of the page is read after it shows.
  home: { requests: 2, statements: 13, reads: 30 },
  'my activity': { requests: 1, statements: 7, reads: 8 },
  'my devices': { requests: 1, statements: 1, reads: 1 },
  'sort my work: no project tab': { requests: 1, statements: 4, reads: 11 },
  'me/usage: all months': { requests: 1, statements: 5, reads: 7 },
  'me/usage: real cost': { requests: 1, statements: 6, reads: 11 },
  'me/activity: export': { requests: 1, statements: 42, reads: 42 },
  'me/project team: export': { requests: 1, statements: 5, reads: 5 },
  // why(perf): the project page loads its detail and its outlook, 4 and 5 statements over 18 and 12 reads; who and what is behind a row is read when the row is opened.
  'my project': { requests: 2, statements: 10, reads: 31 },
  // why(perf): the recap is held to the 12-statement ceiling; its reads include the disowned-session ledger read that keeps the habit cells equal to the totals.
  'me/recap': { requests: 1, statements: 12, reads: 13 },
  // why(perf): measured by CI: 6 statements and 16 reads for the close-out and the same for its export.
  'project close-out': { requests: 1, statements: 7, reads: 22 },
  'project close-out: export': { requests: 1, statements: 7, reads: 22 },
  // why(perf): measured by CI: 7 statements and 16 reads for the statement and its export, one statement more than the close-out on its range frame.
  'project statement': { requests: 1, statements: 8, reads: 19 },
  'project statement: export': { requests: 1, statements: 8, reads: 19 },
  'admin/users': { requests: 1, statements: 3, reads: 3 },
  'admin/teammates': { requests: 1, statements: 2, reads: 2 },
  'admin/placement-check': { requests: 1, statements: 8, reads: 8 },
  // why(perf): the FinOps page and its export are held to the 12-statement route ceiling each until CI measures their real counts.
  'finops: opportunities': { requests: 1, statements: 12, reads: 12 },
  'finops: money by work': { requests: 1, statements: 12, reads: 12 },
  'finops: export': { requests: 1, statements: 12, reads: 12 },
  // why(perf): Practice reads fourteen stored rows and the region names; nothing is worked out on the request.
  'finops: practice': { requests: 1, statements: 4, reads: 4 },
  'finops: practice export': { requests: 1, statements: 5, reads: 4 },
  // why(perf): the campaign list and the campaign form are held to the 12-statement route ceiling each until CI measures their real counts.
  'finops: campaigns': { requests: 1, statements: 12, reads: 12 },
  'finops: campaign form': { requests: 1, statements: 12, reads: 12 },
  // why(perf): My usage's campaign card reads the caller's campaigns and their stored results in one statement and never works a result out.
  'me/campaigns': { requests: 1, statements: 4, reads: 4 },
  // why(perf): the header counts what waits to be sorted, capped, without building the groups; two of its three statements prove the daily totals are current, so the count never reads a person's whole history.
  'chrome: alert counts, platform admin': { requests: 1, statements: 6, reads: 6 },
  'chrome: alert counts, manager': { requests: 1, statements: 5, reads: 5 },
  'my sessions': { requests: 1, statements: 11, reads: 11 },
  // why(perf): the list's reads over the month and the usage still waiting from before it, then the repository groups and the suggestions the groups are built from.
  'sort my work': { requests: 1, statements: 19, reads: 19 },
  'my-projects: alert list': { requests: 1, statements: 2, reads: 2 },
  // why(perf): one statement over the cards. The fixture's cards price none of its usage, so a question to the whole ledger about each card shows up here (issue 1314).
  'admin/rate-cards': { requests: 1, statements: 1, reads: 1 },
  'admin/usage-flags': { requests: 1, statements: 4, reads: 4 },
  'admin/personal-removal': { requests: 1, statements: 6, reads: 6 },
}

function lastMonth(fx: VolumeFixture): { from: string; to: string } {
  const to = fx.params.anchorDay
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10)
  return { from, to }
}

function lastSixtyDays(fx: VolumeFixture): { from: string; to: string } {
  const to = fx.params.anchorDay
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - 59 * 86_400_000).toISOString().slice(0, 10)
  return { from, to }
}

const admin = (fx: VolumeFixture) => fx.sessions.platformAdmin

const campaignOf = (fx: VolumeFixture): string => {
  if (!fx.campaignId) throw new Error('volume gate: a campaign route ran before the campaign was seeded')
  return fx.campaignId
}
const oneRegion = (fx: VolumeFixture) => ({ ...lastMonth(fx), region: fx.largestUnit.regionId })
const allRegions = (fx: VolumeFixture) => ({ ...lastMonth(fx), region: 'all' })
const rollingRegion = (fx: VolumeFixture) => ({ ...lastSixtyDays(fx), region: fx.largestUnit.regionId })
function previousMonth(fx: VolumeFixture): { month: string } {
  const d = new Date(`${fx.params.anchorDay}T00:00:00Z`)
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1))
  return { month: prev.toISOString().slice(0, 7) }
}

export const GATE_ROUTES: GateRoute[] = [
  {
    id: 'reports/region/index',
    family: 'region',
    page: 'reports/region',
    file: 'server/api/v1/reports/region/index.get.ts',
    load: () => import('../../server/api/v1/reports/region/index.get'),
    request: (fx) => ({ session: admin(fx), query: oneRegion(fx) }),
  },
  {
    id: 'reports/region/trend',
    family: 'region',
    page: 'reports/region',
    file: 'server/api/v1/reports/region/trend.get.ts',
    load: () => import('../../server/api/v1/reports/region/trend.get'),
    request: (fx) => ({ session: admin(fx), query: rollingRegion(fx) }),
  },
  {
    id: 'reports/region/drivers',
    family: 'region',
    page: 'reports/region',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: oneRegion(fx) }),
  },
  {
    id: 'reports/region/drivers (by person)',
    peopleList: true,
    family: 'region',
    page: 'reports/region: people',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: { ...oneRegion(fx), axis: 'teammate' } }),
  },
  {
    id: 'reports/region/drivers (project type)',
    family: 'region',
    page: 'reports/region: project type',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: { ...oneRegion(fx), axis: 'project-type' } }),
  },
  {
    id: 'reports/region/drivers (kind of work)',
    family: 'region',
    page: 'reports/region: kind of work',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: { ...oneRegion(fx), axis: 'activity' } }),
  },
  {
    id: 'reports/region/drivers (all regions, project type)',
    family: 'region',
    page: 'reports/region: all regions, project type',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: { ...allRegions(fx), axis: 'project-type' } }),
  },
  {
    id: 'reports/region/drivers (all regions, kind of work)',
    family: 'region',
    page: 'reports/region: all regions, kind of work',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: { ...allRegions(fx), axis: 'activity' } }),
  },
  {
    id: 'reports/region/reporting-lines',
    peopleList: true,
    family: 'region',
    page: 'reports/region',
    file: 'server/api/v1/reports/region/reporting-lines.get.ts',
    load: () => import('../../server/api/v1/reports/region/reporting-lines.get'),
    request: (fx) => ({ session: admin(fx), query: oneRegion(fx) }),
  },
  {
    id: 'reports/region/reporting-lines (billed)',
    peopleList: true,
    family: 'region',
    page: 'reports/region: billed lens',
    file: 'server/api/v1/reports/region/reporting-lines.get.ts',
    load: () => import('../../server/api/v1/reports/region/reporting-lines.get'),
    env: BILLED_ENV,
    request: (fx) => ({ session: admin(fx), query: { ...previousMonth(fx), region: fx.largestUnit.regionId, lane: 'chargeback' } }),
  },
  {
    id: 'reports/region/drivers (billed)',
    family: 'region',
    page: 'reports/region: billed lens',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    env: BILLED_ENV,
    request: (fx) => ({ session: admin(fx), query: { ...previousMonth(fx), region: fx.largestUnit.regionId, lane: 'chargeback' } }),
  },
  {
    id: 'reports/region/seasonality',
    family: 'region',
    page: 'reports/region',
    file: 'server/api/v1/reports/region/seasonality.get.ts',
    load: () => import('../../server/api/v1/reports/region/seasonality.get'),
    request: (fx) => ({ session: admin(fx), query: oneRegion(fx) }),
  },
  {
    id: 'reports/region/active-trend',
    family: 'region',
    page: 'reports/region',
    file: 'server/api/v1/reports/region/active-trend.get.ts',
    load: () => import('../../server/api/v1/reports/region/active-trend.get'),
    request: (fx) => ({ session: admin(fx), query: rollingRegion(fx) }),
  },
  {
    id: 'reports/region/behaviour',
    family: 'region',
    page: 'reports/region',
    file: 'server/api/v1/reports/region/behaviour.get.ts',
    load: () => import('../../server/api/v1/reports/region/behaviour.get'),
    request: (fx) => ({ session: admin(fx), query: rollingRegion(fx) }),
    allowSeqScan: {
      table: 'provider_usage_fact',
      read: 'WITH f AS (SELECT archived_through AS floor FROM provider_usage_archive_state',
      why:
        "The tier-exposure card reads a region's 60-day band of the provider lane, about a quarter of it " +
        '(690,000 of 2.5 million rows). Through indexes 6.6 to 7.3 s, scanned 0.7 s (#671, measured). ' +
        "Part 675's monthly partitions bound the scan to the window's months.",
    },
  },
  {
    id: 'reports/region/index (all regions)',
    family: 'region',
    page: 'reports/region: all regions',
    file: 'server/api/v1/reports/region/index.get.ts',
    load: () => import('../../server/api/v1/reports/region/index.get'),
    request: (fx) => ({ session: admin(fx), query: allRegions(fx) }),
  },
  {
    id: 'reports/region/drivers (all regions, by person)',
    peopleList: true,
    family: 'region',
    page: 'reports/region: all regions, people',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: { ...allRegions(fx), axis: 'teammate' } }),
  },
  {
    id: 'reports/region/reporting-lines (all regions)',
    peopleList: true,
    family: 'region',
    page: 'reports/region: all regions',
    file: 'server/api/v1/reports/region/reporting-lines.get.ts',
    load: () => import('../../server/api/v1/reports/region/reporting-lines.get'),
    request: (fx) => ({ session: admin(fx), query: allRegions(fx) }),
  },
  {
    id: 'reports/region/reporting-lines (all regions, billed)',
    peopleList: true,
    family: 'region',
    page: 'reports/region: all regions, billed lens',
    file: 'server/api/v1/reports/region/reporting-lines.get.ts',
    load: () => import('../../server/api/v1/reports/region/reporting-lines.get'),
    env: BILLED_ENV,
    request: (fx) => ({ session: admin(fx), query: { ...previousMonth(fx), region: 'all', lane: 'chargeback' } }),
  },
  {
    id: 'reports/region/seasonality (all regions)',
    family: 'region',
    page: 'reports/region: all regions',
    file: 'server/api/v1/reports/region/seasonality.get.ts',
    load: () => import('../../server/api/v1/reports/region/seasonality.get'),
    request: (fx) => ({ session: admin(fx), query: allRegions(fx) }),
  },
  {
    id: 'reports/meta',
    family: 'region',
    page: 'reports/meta',
    file: 'server/api/v1/reports/meta.get.ts',
    load: () => import('../../server/api/v1/reports/meta.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'reports/export (region, by person)',
    family: 'region',
    page: 'reports/export: region people',
    file: 'server/api/v1/reports/export.get.ts',
    load: () => import('../../server/api/v1/reports/export.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...oneRegion(fx), scope: 'region', report: 'drivers', axis: 'teammate' },
    }),
    exportCeiling: { rows: 7_000, bytes: 550_000, ms: 4_000 },
  },
  {
    id: 'reports/export (all regions, by person)',
    family: 'region',
    page: 'reports/export: all regions people',
    file: 'server/api/v1/reports/export.get.ts',
    load: () => import('../../server/api/v1/reports/export.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...allRegions(fx), scope: 'region', report: 'drivers', axis: 'teammate' },
    }),
    exportCeiling: { rows: 16_000, bytes: 1_300_000, ms: 6_000 },
  },
  {
    id: 'reports/teammate/[id]',
    family: 'region',
    page: 'reports/teammate',
    file: 'server/api/v1/reports/teammate/[id]/index.get.ts',
    load: () => import('../../server/api/v1/reports/teammate/[id]/index.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), src: 'across' },
      params: { id: fx.people.heavy.teammateId },
    }),
    // why(perf): the report reads its rollup gate again inside one repeatable-read transaction with its data (the transaction and the gate's two reads), so it sends three statements more than its former eleven.
    statementRatchet: 14,
  },
  {
    id: 'reports/teammate/[id]/export',
    family: 'region',
    page: 'reports/teammate: export',
    file: 'server/api/v1/reports/teammate/[id]/export.get.ts',
    load: () => import('../../server/api/v1/reports/teammate/[id]/export.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), src: 'across' },
      params: { id: fx.people.heavy.teammateId },
    }),
    exportCeiling: { rows: 50, bytes: 4_000, ms: 10_000 },
  },
  {
    id: 'reports/project/[code]',
    family: 'region',
    page: 'reports/project',
    file: 'server/api/v1/reports/project/[code].get.ts',
    load: () => import('../../server/api/v1/reports/project/[code].get'),
    request: (fx) => ({
      session: admin(fx),
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
  {
    id: 'reports/project/[code]/spend-lines',
    family: 'region',
    page: 'reports/project: spend lines',
    file: 'server/api/v1/reports/project/[code]/spend-lines.get.ts',
    load: () => import('../../server/api/v1/reports/project/[code]/spend-lines.get'),
    request: (fx) => ({
      session: admin(fx),
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
  {
    id: 'reports/project/[code]/tool-models',
    family: 'region',
    page: 'reports/project: a tool opened',
    file: 'server/api/v1/reports/project/[code]/tool-models.get.ts',
    load: () => import('../../server/api/v1/reports/project/[code]/tool-models.get'),
    request: (fx) => ({
      session: admin(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
  {
    id: 'reports/project/[code]/outlook',
    family: 'region',
    page: 'reports/project',
    file: 'server/api/v1/reports/project/[code]/outlook.get.ts',
    load: () => import('../../server/api/v1/reports/project/[code]/outlook.get'),
    request: (fx) => ({
      session: admin(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    explainReads: true,
  },

  {
    id: 'reports/cost-centres/index',
    family: 'business-units',
    page: 'reports/business-units',
    file: 'server/api/v1/reports/cost-centres/index.get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/index.get'),
    request: (fx) => ({ session: admin(fx), query: lastMonth(fx) }),
  },
  {
    id: 'reports/cost-centres/[ccId]',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit',
    file: 'server/api/v1/reports/cost-centres/[ccId].get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId].get'),
    request: (fx) => ({ session: admin(fx), query: lastMonth(fx), params: { ccId: fx.largestUnit.id } }),
    timeCeilingMs: 9_000,
  },
  {
    id: 'reports/cost-centres/[ccId] (by person)',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit: people',
    file: 'server/api/v1/reports/cost-centres/[ccId].get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId].get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), axis: 'teammate' },
      params: { ccId: fx.largestUnit.id },
    }),
    timeCeilingMs: 9_000,
  },
  {
    id: 'reports/cost-centres/[ccId]/people',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit: more people',
    file: 'server/api/v1/reports/cost-centres/[ccId]/people.get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId]/people.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), limit: '50' },
      params: { ccId: fx.largestUnit.id },
    }),
  },
  {
    id: 'reports/cost-centres/[ccId]/reporting-lines',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit',
    file: 'server/api/v1/reports/cost-centres/[ccId]/reporting-lines.get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId]/reporting-lines.get'),
    request: (fx) => ({
      session: admin(fx),
      query: lastMonth(fx),
      params: { ccId: fx.largestUnit.id },
    }),
  },
  {
    id: 'reports/cost-centres/[ccId]/reporting-lines (billed)',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit: billed lens',
    file: 'server/api/v1/reports/cost-centres/[ccId]/reporting-lines.get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId]/reporting-lines.get'),
    env: BILLED_ENV,
    request: (fx) => ({
      session: admin(fx),
      query: { ...previousMonth(fx), lane: 'chargeback' },
      params: { ccId: fx.largestUnit.id },
    }),
  },
  {
    id: 'reports/cost-centres/[ccId]/over-soft-cap',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit: more over soft cap',
    file: 'server/api/v1/reports/cost-centres/[ccId]/over-soft-cap.get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId]/over-soft-cap.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), group: 'on-no-project', limit: '50' },
      params: { ccId: fx.largestUnit.id },
    }),
  },
  {
    id: 'reports/cost-centres/[ccId]/trend',
    family: 'business-units',
    page: 'reports/business-unit',
    file: 'server/api/v1/reports/cost-centres/[ccId]/trend.get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId]/trend.get'),
    request: (fx) => ({ session: admin(fx), query: lastSixtyDays(fx), params: { ccId: fx.largestUnit.id } }),
    timeCeilingMs: 6_000,
  },
  {
    id: 'reports/export (business unit, over soft cap)',
    family: 'business-units',
    page: 'reports/export: business unit people',
    file: 'server/api/v1/reports/export.get.ts',
    load: () => import('../../server/api/v1/reports/export.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), scope: 'cost-centre', report: 'over-soft-cap', cc: fx.largestUnit.id },
    }),
    exportCeiling: { rows: 150, bytes: 8_000, ms: 2_000 },
  },
  {
    id: 'reports/export (business unit, by person)',
    family: 'business-units',
    page: 'reports/export: business unit drivers people',
    file: 'server/api/v1/reports/export.get.ts',
    load: () => import('../../server/api/v1/reports/export.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), scope: 'cost-centre', report: 'drivers', axis: 'teammate', cc: fx.largestUnit.id },
    }),
    exportCeiling: { rows: 2_500, bytes: 180_000, ms: 15_000 },
  },

  {
    id: 'reports/finance/index',
    family: 'finance',
    page: 'reports/finance',
    file: 'server/api/v1/reports/finance/index.get.ts',
    load: () => import('../../server/api/v1/reports/finance/index.get'),
    request: (fx) => ({ session: admin(fx), query: { month: fx.params.anchorDay.slice(0, 7) } }),
  },
  {
    id: 'reports/finance/trust',
    family: 'finance',
    page: 'reports/finance',
    file: 'server/api/v1/reports/finance/trust.get.ts',
    load: () => import('../../server/api/v1/reports/finance/trust.get'),
    request: (fx) => ({ session: admin(fx), query: { month: fx.params.anchorDay.slice(0, 7) } }),
  },
  {
    id: 'reports/finance/cost-of-pursuit',
    family: 'finance',
    page: 'reports/finance',
    file: 'server/api/v1/reports/finance/cost-of-pursuit.get.ts',
    load: () => import('../../server/api/v1/reports/finance/cost-of-pursuit.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'reports/finance/[couId]',
    peopleList: true,
    family: 'finance',
    page: 'reports/finance: business unit',
    file: 'server/api/v1/reports/finance/[couId].get.ts',
    load: () => import('../../server/api/v1/reports/finance/[couId].get'),
    request: (fx) => ({
      session: admin(fx),
      query: { month: fx.params.anchorDay.slice(0, 7) },
      params: { couId: fx.largestUnit.id },
    }),
  },
  {
    id: 'reports/finance/[couId]/people',
    peopleList: true,
    family: 'finance',
    page: 'reports/finance: business unit, more people',
    file: 'server/api/v1/reports/finance/[couId]/people.get.ts',
    load: () => import('../../server/api/v1/reports/finance/[couId]/people.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { month: fx.params.anchorDay.slice(0, 7), list: 'anthropic', limit: '50' },
      params: { couId: fx.largestUnit.id },
    }),
  },

  {
    id: 'me/usage',
    statementRatchet: 10,
    family: 'my-usage',
    page: 'me/usage',
    file: 'server/api/v1/me/usage.get.ts',
    load: () => import('../../server/api/v1/me/usage.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    id: 'me/insights',
    family: 'my-usage',
    page: 'me/insights',
    file: 'server/api/v1/me/insights.get.ts',
    load: () => import('../../server/api/v1/me/insights.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    id: 'me/month',
    family: 'my-usage',
    page: 'home',
    file: 'server/api/v1/me/month.get.ts',
    load: () => import('../../server/api/v1/me/month.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
    timeCeilingMs: 1_000,
  },
  {
    id: 'me/months',
    family: 'my-usage',
    page: 'me/usage: all months',
    file: 'server/api/v1/me/months.get.ts',
    load: () => import('../../server/api/v1/me/months.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
    timeCeilingMs: 1_000,
  },
  {
    id: 'me/real-cost',
    family: 'my-usage',
    page: 'me/usage: real cost',
    file: 'server/api/v1/me/real-cost.get.ts',
    load: () => import('../../server/api/v1/me/real-cost.get'),
    request: (fx) => ({ session: fx.sessions.heavy, query: { month: fx.params.anchorDay.slice(0, 7) } }),
    explainReads: true,
    timeCeilingMs: 1_000,
  },
  {
    id: 'me/usage/tool',
    family: 'my-usage',
    page: 'me/usage: a tool opened',
    file: 'server/api/v1/me/usage/tool.get.ts',
    load: () => import('../../server/api/v1/me/usage/tool.get'),
    request: (fx) => ({ session: fx.sessions.heavy, query: { tool: 'claude' } }),
    explainReads: true,
  },
  {
    // why(perf): a range from the seed's first day, so its older days lie past the 62-day sweep horizon, the shape of This quarter and Year to date; it is held to the month view's statements and reads.
    id: 'me/usage (whole seed range)',
    statementRatchet: 10,
    // why(perf): My usage's page budget: a raw read of the older days fits the statement count but not this time.
    timeCeilingMs: 3_000,
    family: 'my-usage',
    page: 'me/usage: whole seed range',
    file: 'server/api/v1/me/usage.get.ts',
    load: () => import('../../server/api/v1/me/usage.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: {
        from: new Date(Date.parse(`${fx.params.anchorDay}T00:00:00Z`) - (fx.params.days - 1) * 86_400_000).toISOString().slice(0, 10),
        to: fx.params.anchorDay,
      },
    }),
    explainReads: true,
  },
  {
    // why(perf): a range from the seed's first day, so its older days lie past the 62-day sweep horizon, the shape of This quarter and Year to date; a raw read of them timed out at 30 s on dev.
    id: 'me/cost-centres (whole seed range)',
    statementRatchet: 13,
    timeCeilingMs: 3_000,
    family: 'business-units',
    page: 'me/cost-centres: whole seed range',
    file: 'server/api/v1/me/cost-centres.get.ts',
    load: () => import('../../server/api/v1/me/cost-centres.get'),
    request: (fx) => ({
      session: fx.sessions.unitOwner,
      query: {
        from: new Date(Date.parse(`${fx.params.anchorDay}T00:00:00Z`) - (fx.params.days - 1) * 86_400_000).toISOString().slice(0, 10),
        to: fx.params.anchorDay,
      },
    }),
    explainReads: true,
  },
  {
    id: 'me/home',
    // why(perf): two statements more than before for the live copy and its check, as My usage makes; its own default project, fleet operator and heavy live day runs match.
    statementRatchet: 8,
    family: 'my-usage',
    page: 'home',
    file: 'server/api/v1/me/home.get.ts',
    load: () => import('../../server/api/v1/me/home.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    id: 'me/sessions (month list)',
    family: 'my-usage',
    page: 'my sessions',
    file: 'server/api/v1/me/sessions/index.get.ts',
    load: () => import('../../server/api/v1/me/sessions/index.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    id: 'me/sort',
    statementRatchet: 19,
    family: 'my-usage',
    page: 'sort my work',
    file: 'server/api/v1/me/sort.get.ts',
    load: () => import('../../server/api/v1/me/sort.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    id: 'me/activity',
    family: 'my-usage',
    page: 'my activity',
    file: 'server/api/v1/me/activity.get.ts',
    load: () => import('../../server/api/v1/me/activity.get'),
    request: (fx) => ({ session: fx.sessions.heavy, query: { limit: '25' } }),
    explainReads: true,
  },
  {
    id: 'me/instances',
    family: 'my-usage',
    page: 'my devices',
    file: 'server/api/v1/me/instances.get.ts',
    load: () => import('../../server/api/v1/me/instances.get'),
    request: (fx) => ({ session: fx.sessions.heavy, query: { limit: '500', spend: 'none' } }),
    explainReads: true,
  },
  {
    id: 'me/sessions/untagged',
    family: 'my-usage',
    page: 'sort my work: no project tab',
    file: 'server/api/v1/me/sessions/untagged.get.ts',
    load: () => import('../../server/api/v1/me/sessions/untagged.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    id: 'me/activity/export',
    family: 'my-usage',
    page: 'me/activity: export',
    file: 'server/api/v1/me/activity/export.get.ts',
    load: () => import('../../server/api/v1/me/activity/export.get'),
    request: (fx) => ({ session: fx.sessions.heavy, query: { limit: String(ACTIVITY_EXPORT_MAX) } }),
    statementRatchet: 42,
    exportCeiling: { rows: ACTIVITY_EXPORT_MAX, bytes: 800_000, ms: 4_000 },
  },
  {
    id: 'me/projects/[code]/team/export',
    family: 'my-usage',
    page: 'me/project team: export',
    file: 'server/api/v1/me/projects/[code]/team/export.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/team/export.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    exportCeiling: { rows: 20, bytes: 2_000, ms: 2_000 },
  },
  {
    id: 'me/projects/[code]',
    family: 'my-usage',
    page: 'my project',
    file: 'server/api/v1/me/projects/[code]/index.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/index.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    explainReads: true,
    timeCeilingMs: 1_300,
  },
  {
    id: 'me/projects/[code]/tool-models',
    family: 'my-usage',
    page: 'me/project: a tool opened',
    file: 'server/api/v1/me/projects/[code]/tool-models.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/tool-models.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
  {
    id: 'me/projects/[code]/tool-models (whole life)',
    endedProject: true,
    family: 'my-usage',
    page: 'me/project: a tool opened, whole life',
    file: 'server/api/v1/me/projects/[code]/tool-models.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/tool-models.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
  {
    id: 'me/projects/[code]/spend-lines: one person',
    family: 'my-usage',
    page: 'me/project: a person opened',
    file: 'server/api/v1/me/projects/[code]/spend-lines.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/spend-lines.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: { ...lastMonth(fx), person: fx.sessions.heavy.teammateId },
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
  {
    id: 'me/projects/[code]/outlook',
    family: 'my-usage',
    page: 'my project',
    file: 'server/api/v1/me/projects/[code]/outlook.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/outlook.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    explainReads: true,
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/recap',
    family: 'my-usage',
    page: 'me/recap',
    file: 'server/api/v1/me/recap.get.ts',
    load: () => import('../../server/api/v1/me/recap.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    id: 'me/projects/[code]/close-out',
    endedProject: true,
    family: 'my-usage',
    page: 'project close-out',
    file: 'server/api/v1/me/projects/[code]/close-out/index.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/close-out/index.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    explainReads: true,
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/projects/[code]/close-out/export',
    endedProject: true,
    family: 'my-usage',
    page: 'project close-out: export',
    file: 'server/api/v1/me/projects/[code]/close-out/export.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/close-out/export.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    exportCeiling: { rows: 100, bytes: 20_000, ms: 2_000 },
  },
  {
    id: 'me/projects/[code]/statement',
    family: 'my-usage',
    page: 'project statement',
    file: 'server/api/v1/me/projects/[code]/statement/index.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/statement/index.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    explainReads: true,
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/projects/[code]/statement/export',
    family: 'my-usage',
    page: 'project statement: export',
    file: 'server/api/v1/me/projects/[code]/statement/export.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/statement/export.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    exportCeiling: { rows: 100, bytes: 20_000, ms: 2_000 },
  },

  {
    id: 'admin/users',
    peopleList: true,
    family: 'admin-people',
    page: 'admin/users',
    file: 'server/api/v1/admin/users/index.get.ts',
    load: () => import('../../server/api/v1/admin/users/index.get'),
    request: (fx) => ({ session: admin(fx), query: { region: fx.largestUnit.regionId } }),
  },
  {
    id: 'admin/teammates',
    peopleList: true,
    family: 'admin-people',
    page: 'admin/teammates',
    file: 'server/api/v1/admin/teammates.get.ts',
    load: () => import('../../server/api/v1/admin/teammates.get'),
    request: (fx) => ({ session: admin(fx), query: { region: fx.largestUnit.regionId } }),
  },
  {
    id: 'admin/placement-check',
    peopleList: true,
    family: 'admin-people',
    page: 'admin/placement-check',
    file: 'server/api/v1/admin/placement-check/index.get.ts',
    load: () => import('../../server/api/v1/admin/placement-check/index.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'finops/opportunities',
    finopsSnapshot: true,
    family: 'finance',
    page: 'finops: opportunities',
    file: 'server/api/v1/finops/opportunities.get.ts',
    load: () => import('../../server/api/v1/finops/opportunities.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'finops/money-by-work',
    finopsSnapshot: true,
    family: 'finance',
    page: 'finops: money by work',
    file: 'server/api/v1/finops/money-by-work.get.ts',
    load: () => import('../../server/api/v1/finops/money-by-work.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'finops/export',
    finopsSnapshot: true,
    family: 'finance',
    page: 'finops: export',
    file: 'server/api/v1/finops/export.get.ts',
    load: () => import('../../server/api/v1/finops/export.get'),
    request: (fx) => ({ session: admin(fx) }),
    exportCeiling: { rows: 2_000, bytes: 600_000, ms: 4_000 },
  },
  {
    id: 'finops/practice',
    finopsSnapshot: true,
    family: 'finance',
    page: 'finops: practice',
    file: 'server/api/v1/finops/practice/index.get.ts',
    load: () => import('../../server/api/v1/finops/practice/index.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'finops/practice/export',
    finopsSnapshot: true,
    family: 'finance',
    page: 'finops: practice export',
    file: 'server/api/v1/finops/practice/export.get.ts',
    load: () => import('../../server/api/v1/finops/practice/export.get'),
    request: (fx) => ({ session: admin(fx) }),
    exportCeiling: { rows: 600, bytes: 200_000, ms: 2_000 },
  },
  {
    id: 'finops/campaigns',
    finopsCampaign: true,
    family: 'finance',
    page: 'finops: campaigns',
    file: 'server/api/v1/finops/campaigns/index.get.ts',
    load: () => import('../../server/api/v1/finops/campaigns/index.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'finops/campaigns/options',
    finopsCampaign: true,
    family: 'finance',
    page: 'finops: campaign form',
    file: 'server/api/v1/finops/campaigns/options.get.ts',
    load: () => import('../../server/api/v1/finops/campaigns/options.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'me/campaigns',
    finopsCampaign: true,
    family: 'my-usage',
    page: 'me/campaigns',
    file: 'server/api/v1/me/campaigns.get.ts',
    load: () => import('../../server/api/v1/me/campaigns.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
  },
  {
    id: 'me/alert-counts (platform admin)',
    alertVolume: true,
    family: 'admin-people',
    page: 'chrome: alert counts, platform admin',
    file: 'server/api/v1/me/alert-counts.get.ts',
    load: () => import('../../server/api/v1/me/alert-counts.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
  },
  {
    id: 'me/alert-counts (manager)',
    alertVolume: true,
    family: 'my-usage',
    page: 'chrome: alert counts, manager',
    file: 'server/api/v1/me/alert-counts.get.ts',
    load: () => import('../../server/api/v1/me/alert-counts.get'),
    request: (fx) => ({ session: fx.alertManager! }),
  },
  {
    id: 'me/alerts (my projects)',
    alertVolume: true,
    family: 'my-usage',
    page: 'my-projects: alert list',
    file: 'server/api/v1/me/alerts.get.ts',
    load: () => import('../../server/api/v1/me/alerts.get'),
    request: (fx) => ({ session: fx.alertManager!, query: { menu: 'my-projects' } }),
  },
  {
    id: 'admin/rate-cards',
    family: 'admin-people',
    page: 'admin/rate-cards',
    file: 'server/api/v1/admin/rate-cards/index.get.ts',
    load: () => import('../../server/api/v1/admin/rate-cards/index.get'),
    request: (fx) => ({ session: admin(fx) }),
  },
  {
    id: 'admin/usage-flags',
    alertVolume: true,
    peopleList: 'rows',
    family: 'admin-people',
    page: 'admin/usage-flags',
    file: 'server/api/v1/admin/usage-flags.get.ts',
    load: () => import('../../server/api/v1/admin/usage-flags.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
  },
  {
    id: 'admin/personal-removal',
    family: 'admin-people',
    page: 'admin/personal-removal',
    file: 'server/api/v1/admin/personal-removal.get.ts',
    load: () => import('../../server/api/v1/admin/personal-removal.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
    timeCeilingMs: 6_000,
  },
]

// why(invariant): the campaign page needs the id of the campaign the gate seeds, which a perf-run fixture does not hold, so it is gated here rather than in GATE_ROUTES, which the perf run walks.
export const CAMPAIGN_GATE_ROUTES: GateRoute[] = [
  {
    id: 'finops/campaigns/[id] (no stored result)',
    finopsCampaign: true,
    family: 'finance',
    page: 'finops: campaign',
    file: 'server/api/v1/finops/campaigns/[id].get.ts',
    load: () => import('../../server/api/v1/finops/campaigns/[id].get'),
    request: (fx) => ({ session: admin(fx), params: { id: campaignOf(fx) } }),
    timeCeilingMs: 6_000,
  },
]

// why(perf): a campaign with no stored result works it out in the request; held to the 12-statement route ceiling until CI measures the real count.
export const CAMPAIGN_FIRST_LOAD: Record<string, { requests: number; statements: number; reads: number }> = {
  'finops: campaign': { requests: 1, statements: 12, reads: 12 },
}

export const ASSIGNED_GATE_ROUTES: GateRoute[] = [
  {
    id: 'reports/project/[code] (assigned usage)',
    family: 'region',
    page: 'reports/project: assigned usage',
    file: 'server/api/v1/reports/project/[code].get.ts',
    load: () => import('../../server/api/v1/reports/project/[code].get'),
    request: (fx) => ({
      session: admin(fx),
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/projects/[code]/team/export (assigned usage)',
    family: 'my-usage',
    page: 'me/project team: export, assigned usage',
    file: 'server/api/v1/me/projects/[code]/team/export.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/team/export.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
    exportCeiling: { rows: 21, bytes: 2_200, ms: 10_000 },
  },
  {
    id: 'me/sessions/untagged (covered by an assignment)',
    family: 'my-usage',
    page: 'home: covered by an assignment',
    file: 'server/api/v1/me/sessions/untagged.get.ts',
    load: () => import('../../server/api/v1/me/sessions/untagged.get'),
    request: (fx) => ({ session: fx.assignedPerson ?? fx.sessions.manager }),
  },
  {
    id: 'reports/cost-centres/[ccId] (assigned usage)',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit: assigned usage',
    file: 'server/api/v1/reports/cost-centres/[ccId].get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId].get'),
    request: (fx) => ({ session: admin(fx), query: lastMonth(fx), params: { ccId: fx.largestUnit.id } }),
    timeCeilingMs: 9_000,
  },
]

export const DEFAULT_GATE_ROUTES: GateRoute[] = [
  {
    id: 'me/home (own default project)',
    statementRatchet: 8,
    family: 'my-usage',
    page: 'home: own default project',
    file: 'server/api/v1/me/home.get.ts',
    load: () => import('../../server/api/v1/me/home.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/usage (own default project)',
    statementRatchet: 10,
    family: 'my-usage',
    page: 'me/usage: own default project',
    file: 'server/api/v1/me/usage.get.ts',
    load: () => import('../../server/api/v1/me/usage.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    timeCeilingMs: 3_000,
  },
  {
    id: 'me/projects/summary (own default project)',
    statementRatchet: 34,
    family: 'my-usage',
    page: 'me/projects: own default project',
    file: 'server/api/v1/me/projects/summary.get.ts',
    load: () => import('../../server/api/v1/me/projects/summary.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    timeCeilingMs: 2_000,
  },
]

const operator = (fx: VolumeFixture) => {
  if (!fx.sessions.operator || !fx.people.operator) throw new Error('volume gate: the seed has no fleet operator')
  return { session: fx.sessions.operator, person: fx.people.operator }
}
export const OPERATOR_GATE_ROUTES: GateRoute[] = [
  {
    id: 'me/usage (fleet operator)',
    statementRatchet: 10,
    family: 'my-usage',
    page: 'me/usage: fleet operator',
    file: 'server/api/v1/me/usage.get.ts',
    load: () => import('../../server/api/v1/me/usage.get'),
    request: (fx) => ({ session: operator(fx).session }),
    explainReads: true,
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/home (fleet operator)',
    statementRatchet: 8,
    family: 'my-usage',
    page: 'home: fleet operator',
    file: 'server/api/v1/me/home.get.ts',
    load: () => import('../../server/api/v1/me/home.get'),
    request: (fx) => ({ session: operator(fx).session }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  {
    id: 'me/activity (fleet operator)',
    family: 'my-usage',
    page: 'home: fleet operator, activity',
    file: 'server/api/v1/me/activity.get.ts',
    load: () => import('../../server/api/v1/me/activity.get'),
    request: (fx) => ({ session: operator(fx).session, query: { limit: '25' } }),
    explainReads: true,
  },
  {
    id: 'me/instances (fleet operator)',
    family: 'my-usage',
    page: 'home: fleet operator, devices',
    file: 'server/api/v1/me/instances.get.ts',
    load: () => import('../../server/api/v1/me/instances.get'),
    request: (fx) => ({ session: operator(fx).session, query: { limit: '500', spend: 'none' } }),
    explainReads: true,
  },
  {
    id: 'me/sessions/untagged (fleet operator)',
    family: 'my-usage',
    page: 'home: fleet operator, untagged',
    file: 'server/api/v1/me/sessions/untagged.get.ts',
    load: () => import('../../server/api/v1/me/sessions/untagged.get'),
    request: (fx) => ({ session: operator(fx).session }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  {
    id: 'reports/teammate/[id] (fleet operator)',
    family: 'region',
    page: 'reports/teammate: fleet operator',
    file: 'server/api/v1/reports/teammate/[id]/index.get.ts',
    load: () => import('../../server/api/v1/reports/teammate/[id]/index.get'),
    request: (fx) => ({
      session: admin(fx),
      query: { ...lastMonth(fx), src: 'across' },
      params: { id: operator(fx).person.teammateId },
    }),
    explainReads: true,
    // why(perf): the report reads its rollup gate again inside one repeatable-read transaction with its data (the transaction and the gate's two reads), so it sends three statements more than its former eleven.
    statementRatchet: 14,
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/projects/[code] (fleet operator)',
    family: 'my-usage',
    page: 'my project: fleet operator',
    file: 'server/api/v1/me/projects/[code]/index.get.ts',
    load: () => import('../../server/api/v1/me/projects/[code]/index.get'),
    request: (fx) => ({
      session: operator(fx).session,
      query: lastMonth(fx),
      params: { code: operator(fx).person.projectCode ?? '' },
    }),
    explainReads: true,
    timeCeilingMs: 1_300,
  },
]

const todayHeavy = (fx: VolumeFixture) => {
  if (!fx.sessions.todayHeavy) throw new Error('volume gate: the seed has no heavy person-day today')
  return fx.sessions.todayHeavy
}
// why(perf): issue 814. One account on dev writes about 70,000 attribution rows in a UTC day (3,000 an hour, two instances). Measured by the product owner: /api/v1/me/usage database time was 1.1 s at 01:00Z and 5.2 s at 20:25Z, growing with the day's raw rows, which the routes resolve again on every request. The seed gives one person that day (TODAY_HEAVY_ROWS) and these routes run as them. The ceilings are the ones the same routes already hold for the fleet operator and the default-project person, so the fix must make them independent of today's rows, not looser.
export const TODAY_HEAVY_GATE_ROUTES: GateRoute[] = [
  {
    id: 'me/usage (heavy live day)',
    statementRatchet: 10,
    family: 'my-usage',
    page: 'me/usage: heavy live day',
    file: 'server/api/v1/me/usage.get.ts',
    load: () => import('../../server/api/v1/me/usage.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/usage/tool (heavy live day)',
    family: 'my-usage',
    page: 'me/usage: heavy live day, a tool opened',
    file: 'server/api/v1/me/usage/tool.get.ts',
    load: () => import('../../server/api/v1/me/usage/tool.get'),
    request: (fx) => ({ session: todayHeavy(fx), query: { tool: 'claude' } }),
    explainReads: true,
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/home (heavy live day)',
    statementRatchet: 8,
    family: 'my-usage',
    page: 'home: heavy live day',
    file: 'server/api/v1/me/home.get.ts',
    load: () => import('../../server/api/v1/me/home.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  {
    id: 'me/projects/summary (heavy live day)',
    statementRatchet: 34,
    family: 'my-usage',
    page: 'me/projects: heavy live day',
    file: 'server/api/v1/me/projects/summary.get.ts',
    load: () => import('../../server/api/v1/me/projects/summary.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 2_000,
  },
  // why(perf): the dev read of 27 Nov had Home and My usage over their limits with these two client-side calls among the slowest on the page (suggestions 650-690 ms on both pages), and neither ran as the heavy-day person, so CI could not see their share. The ceilings bound what the page waits on before it settles.
  {
    id: 'me/sessions/suggestions (heavy live day)',
    family: 'my-usage',
    page: 'home and me/usage: heavy live day, suggestions',
    file: 'server/api/v1/me/sessions/suggestions.get.ts',
    load: () => import('../../server/api/v1/me/sessions/suggestions.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  // why(perf): the header asks for the count on every page; run only as an admin and a manager, it hid a read of the person's whole history (45 s on Dev, 24 Dec).
  {
    id: 'me/alert-counts (heavy person)',
    family: 'my-usage',
    page: 'chrome: alert counts, heavy person',
    file: 'server/api/v1/me/alert-counts.get.ts',
    load: () => import('../../server/api/v1/me/alert-counts.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  {
    id: 'me/alert-counts (heavy live day)',
    family: 'my-usage',
    page: 'chrome: alert counts, heavy live day',
    file: 'server/api/v1/me/alert-counts.get.ts',
    load: () => import('../../server/api/v1/me/alert-counts.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  {
    id: 'me/sessions (heavy live day)',
    family: 'my-usage',
    page: 'my sessions: heavy live day',
    file: 'server/api/v1/me/sessions/index.get.ts',
    load: () => import('../../server/api/v1/me/sessions/index.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  {
    id: 'me/sort (heavy live day)',
    statementRatchet: 19,
    family: 'my-usage',
    page: 'sort my work: heavy live day',
    file: 'server/api/v1/me/sort.get.ts',
    load: () => import('../../server/api/v1/me/sort.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 800,
  },
  {
    id: 'me/sessions/untagged (heavy live day)',
    family: 'my-usage',
    page: 'home: heavy live day, untagged',
    file: 'server/api/v1/me/sessions/untagged.get.ts',
    load: () => import('../../server/api/v1/me/sessions/untagged.get'),
    request: (fx) => ({ session: todayHeavy(fx) }),
    explainReads: true,
    timeCeilingMs: 800,
  },
]

export const ASSIGNED_FIRST_LOAD: Record<string, { requests: number; statements: number; reads: number }> = {
  'reports/project: assigned usage': { requests: 1, statements: 12, reads: 12 },
  'me/project team: export, assigned usage': { requests: 1, statements: 8, reads: 8 },
  // why(perf): as home, the repo groups and the detection switch in the worklist's last wave, two reads more.
  'home: covered by an assignment': { requests: 1, statements: 9, reads: 11 },
  // why(perf): the drill loads both Burn splits so switching them is instant, two reads more than before.
  // why(perf): tier exposure reads Codex usage from the usage rollup in its own statement (Codex has no provider rows), one statement and read more.
  'reports/business-unit: assigned usage': { requests: 1, statements: 10, reads: 31 },
}

export const GATED_FOLDERS = ['server/api/v1/reports'] as const

const assignedOf = (fx: VolumeFixture) => {
  if (!fx.assigned) throw new Error('volume gate: PREVIEW_GATE_ROUTES ran before the assignment was seeded')
  return fx.assigned
}
export const PREVIEW_GATE_ROUTES: GateRoute[] = [
  {
    id: 'reports/cost-centres/index (broken down by)',
    family: 'business-units',
    page: 'reports/business-units: broken down by',
    file: 'server/api/v1/reports/cost-centres/index.get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/index.get'),
    request: (fx) => ({ session: admin(fx), query: lastMonth(fx) }),
  },
  {
    id: 'reports/cost-centres/[ccId] (broken down by)',
    peopleList: true,
    family: 'business-units',
    page: 'reports/business-unit: broken down by',
    file: 'server/api/v1/reports/cost-centres/[ccId].get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId].get'),
    request: (fx) => ({ session: admin(fx), query: lastMonth(fx), params: { ccId: fx.largestUnit.id } }),
    timeCeilingMs: 9_000,
  },
  {
    id: 'assignments/index',
    family: 'admin-people',
    page: 'assignments',
    file: 'server/api/v1/assignments/index.get.ts',
    load: () => import('../../server/api/v1/assignments/index.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
  },
  {
    id: 'assignments/options',
    family: 'admin-people',
    page: 'assignments',
    file: 'server/api/v1/assignments/options.get.ts',
    load: () => import('../../server/api/v1/assignments/options.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
  },
  {
    id: 'assignments/[id]',
    family: 'admin-people',
    page: 'assignments: one opened',
    file: 'server/api/v1/assignments/[id]/index.get.ts',
    load: () => import('../../server/api/v1/assignments/[id]/index.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, params: { id: assignedOf(fx).assignmentId } }),
  },
  {
    id: 'assignments/[id]/preview',
    family: 'admin-people',
    page: 'assignments: one opened',
    file: 'server/api/v1/assignments/[id]/preview.post.ts',
    load: () => import('../../server/api/v1/assignments/[id]/preview.post'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, method: 'POST', params: { id: assignedOf(fx).assignmentId } }),
  },
  {
    id: 'assignments/preview (a unit)',
    family: 'admin-people',
    page: 'assignments: the editor',
    file: 'server/api/v1/assignments/preview.post.ts',
    load: () => import('../../server/api/v1/assignments/preview.post'),
    request: (fx) => ({
      session: fx.sessions.platformAdmin,
      method: 'POST',
      body: {
        shares: [{ projectId: assignedOf(fx).projectId, pct: 100 }],
        units: [fx.midUnit.id],
        fromDay: assignedOf(fx).fromDay,
        toDay: null,
      },
    }),
  },
  {
    id: 'assignments/people',
    family: 'admin-people',
    peopleList: true,
    page: 'assignments: the editor',
    file: 'server/api/v1/assignments/people.get.ts',
    load: () => import('../../server/api/v1/assignments/people.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, query: { q: 'an' } }),
  },
  {
    id: 'me/activity (counts towards)',
    family: 'my-usage',
    page: 'my usage: counts towards',
    file: 'server/api/v1/me/activity.get.ts',
    load: () => import('../../server/api/v1/me/activity.get'),
    request: (fx) => ({ session: fx.assignedPerson ?? fx.sessions.manager }),
  },
  {
    id: 'me/ai-budget (your AI)',
    family: 'my-usage',
    page: 'my usage: your AI',
    file: 'server/api/v1/me/ai-budget.get.ts',
    load: () => import('../../server/api/v1/me/ai-budget.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    explainReads: true,
  },
  {
    // why(perf): My usage sends its range to this panel; from the seed's first day its older days lie past the 62-day sweep horizon, the shape of This quarter and Year to date.
    id: 'me/ai-budget (whole seed range)',
    family: 'my-usage',
    page: 'my usage: your AI, whole seed range',
    timeCeilingMs: 3_000,
    file: 'server/api/v1/me/ai-budget.get.ts',
    load: () => import('../../server/api/v1/me/ai-budget.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: {
        from: new Date(Date.parse(`${fx.params.anchorDay}T00:00:00Z`) - (fx.params.days - 1) * 86_400_000).toISOString().slice(0, 10),
        to: fx.params.anchorDay,
      },
    }),
    explainReads: true,
  },
  {
    id: 'me/assignments',
    family: 'my-usage',
    page: 'my usage: counts towards',
    file: 'server/api/v1/me/assignments.get.ts',
    load: () => import('../../server/api/v1/me/assignments.get'),
    request: (fx) => ({ session: fx.assignedPerson ?? fx.sessions.manager }),
  },
  {
    id: 'projects/[id]/assignments',
    family: 'my-usage',
    page: 'me/project: assignments, read again',
    file: 'server/api/v1/projects/[id]/assignments.get.ts',
    load: () => import('../../server/api/v1/projects/[id]/assignments.get'),
    request: (fx) => ({ session: fx.sessions.heavy, params: { id: assignedOf(fx).projectId } }),
  },
  {
    id: 'ai-budget/summary (overview)',
    family: 'budget',
    page: 'ai-budget: overview',
    file: 'server/api/v1/ai-budget/summary.get.ts',
    load: () => import('../../server/api/v1/ai-budget/summary.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
    statementRatchet: 20,
    timeCeilingMs: 3_000,
  },
  {
    id: 'ai-budget/tools (by tool)',
    family: 'budget',
    page: 'ai-budget: by tool',
    file: 'server/api/v1/ai-budget/tools.get.ts',
    load: () => import('../../server/api/v1/ai-budget/tools.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
    statementRatchet: 20,
    timeCeilingMs: 3_000,
  },
  {
    id: 'ai-budget/units (by unit)',
    family: 'budget',
    page: 'ai-budget: by unit',
    file: 'server/api/v1/ai-budget/units.get.ts',
    load: () => import('../../server/api/v1/ai-budget/units.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
    statementRatchet: 14,
    timeCeilingMs: 3_000,
  },
  {
    id: 'ai-budget/units (one unit opened)',
    family: 'budget',
    page: 'ai-budget: one unit opened',
    file: 'server/api/v1/ai-budget/units.get.ts',
    load: () => import('../../server/api/v1/ai-budget/units.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, query: { unit: fx.largestUnit.id } }),
    peopleList: true,
    statementRatchet: 20,
    timeCeilingMs: 6_000,
  },
  {
    id: 'ai-budget/unit-changes (one unit)',
    family: 'budget',
    page: 'ai-budget: one unit opened',
    file: 'server/api/v1/ai-budget/unit-changes.get.ts',
    load: () => import('../../server/api/v1/ai-budget/unit-changes.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, query: { unit: fx.largestUnit.id, changes: 'model:50' } }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'ai-budget/unit-opening (head)',
    family: 'budget',
    page: 'ai-budget: unit opening head',
    file: 'server/api/v1/ai-budget/unit-opening/[ccId].get.ts',
    load: () => import('../../server/api/v1/ai-budget/unit-opening/[ccId].get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, params: { ccId: fx.largestUnit.id } }),
  },
  {
    id: 'ai-budget/unit-opening (detail)',
    family: 'budget',
    page: 'ai-budget: unit opening detail',
    file: 'server/api/v1/ai-budget/unit-opening/[ccId]/detail.get.ts',
    load: () => import('../../server/api/v1/ai-budget/unit-opening/[ccId]/detail.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, params: { ccId: fx.largestUnit.id } }),
  },
  {
    id: 'ai-budget/unit-opening (ending projects)',
    family: 'budget',
    page: 'ai-budget: unit opening ending projects',
    file: 'server/api/v1/ai-budget/unit-opening/[ccId]/ending.get.ts',
    load: () => import('../../server/api/v1/ai-budget/unit-opening/[ccId]/ending.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, params: { ccId: fx.largestUnit.id } }),
  },
  {
    id: 'ai-budget/unit-opening (project path)',
    family: 'budget',
    page: 'ai-budget: unit opening project path',
    file: 'server/api/v1/ai-budget/unit-opening/[ccId]/project-path.get.ts',
    load: () => import('../../server/api/v1/ai-budget/unit-opening/[ccId]/project-path.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, params: { ccId: fx.largestUnit.id } }),
  },
  {
    id: 'ai-budget/unit-backing (who stands behind the spend)',
    family: 'budget',
    page: 'ai-budget: who stands behind the spend',
    file: 'server/api/v1/ai-budget/unit-backing.get.ts',
    load: () => import('../../server/api/v1/ai-budget/unit-backing.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin }),
  },
  {
    id: 'ai-budget/export (units csv)',
    family: 'budget',
    page: 'ai-budget: units csv',
    file: 'server/api/v1/ai-budget/export.get.ts',
    load: () => import('../../server/api/v1/ai-budget/export.get'),
    request: (fx) => ({ session: fx.sessions.platformAdmin, query: { report: 'units' } }),
    exportCeiling: { rows: 2_000, bytes: 400_000, ms: 6_000 },
    statementRatchet: 14,
  },
]

export const PREVIEW_FIRST_LOAD: Record<string, { requests: number; statements: number; reads: number }> = {
  'reports/business-units: broken down by': { requests: 1, statements: 11, reads: 11 },
  // why(perf): the drill loads both Burn splits so switching them is instant, two reads more than before.
  // why(perf): tier exposure reads Codex usage from the usage rollup in its own statement (Codex has no provider rows), one statement and read more.
  'reports/business-unit: broken down by': { requests: 1, statements: 11, reads: 33 },
  assignments: { requests: 2, statements: 7, reads: 7 },
  'assignments: one opened': { requests: 2, statements: 12, reads: 12 },
  'assignments: the editor': { requests: 2, statements: 12, reads: 12 },
  'my usage: counts towards': { requests: 2, statements: 15, reads: 16 },
  'my usage: your AI': { requests: 1, statements: 7, reads: 7 },
  // why(perf): a range other than the month reads its projects once more than the month view.
  'my usage: your AI, whole seed range': { requests: 1, statements: 8, reads: 8 },
  'me/project: assignments, read again': { requests: 1, statements: 5, reads: 5 },
  'ai-budget: overview': { requests: 1, statements: 20, reads: 20 },
  'ai-budget: by tool': { requests: 1, statements: 20, reads: 20 },
  'ai-budget: by unit': { requests: 1, statements: 14, reads: 14 },
  'ai-budget: one unit opened': { requests: 2, statements: 32, reads: 32 },
  'ai-budget: units csv': { requests: 1, statements: 14, reads: 14 },
  'ai-budget: unit opening head': { requests: 1, statements: 12, reads: 12 },
  'ai-budget: unit opening detail': { requests: 1, statements: 12, reads: 12 },
  'ai-budget: unit opening ending projects': { requests: 1, statements: 12, reads: 12 },
  'ai-budget: unit opening project path': { requests: 1, statements: 12, reads: 12 },
  'ai-budget: who stands behind the spend': { requests: 1, statements: 12, reads: 12 },
}

export const M365_FIRST_LOAD: Record<string, { requests: number; statements: number; reads: number }> = {
  'm365: microsoft page': { requests: 2, statements: 24, reads: 40 },
}

export const M365_GATE_ROUTES: GateRoute[] = [
  {
    id: 'me/m365 (heavy person)',
    family: 'my-usage',
    page: 'm365: my usage card',
    file: 'server/api/v1/me/m365/index.get.ts',
    load: () => import('../../server/api/v1/me/m365/index.get'),
    request: (fx) => ({ session: fx.sessions.heavy, query: lastMonth(fx) }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'me/m365/balance (cached)',
    family: 'my-usage',
    page: 'm365: my usage card',
    file: 'server/api/v1/me/m365/balance.get.ts',
    load: () => import('../../server/api/v1/me/m365/balance.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'm365/limits/units/[ccId] (largest unit)',
    family: 'business-units',
    page: 'm365: business unit limit line',
    file: 'server/api/v1/m365/limits/units/[ccId].get.ts',
    load: () => import('../../server/api/v1/m365/limits/units/[ccId].get'),
    request: (fx) => ({ session: admin(fx), params: { ccId: fx.largestUnit.id } }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'm365/microsoft (page)',
    family: 'business-units',
    page: 'm365: microsoft page',
    file: 'server/api/v1/m365/microsoft.get.ts',
    load: () => import('../../server/api/v1/m365/microsoft.get'),
    request: (fx) => ({ session: admin(fx) }),
    // why(perf): the page reads everything from one snapshot, and the statement that asks for it is the one more than the ceiling.
    statementRatchet: 13,
    timeCeilingMs: 1_500,
  },
  {
    id: 'm365/microsoft/credits',
    family: 'business-units',
    page: 'm365: microsoft page',
    file: 'server/api/v1/m365/microsoft/credits.get.ts',
    load: () => import('../../server/api/v1/m365/microsoft/credits.get'),
    request: (fx) => ({ session: admin(fx) }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'm365/microsoft/export',
    family: 'business-units',
    page: 'm365: microsoft seats download',
    file: 'server/api/v1/m365/microsoft/export.get.ts',
    load: () => import('../../server/api/v1/m365/microsoft/export.get'),
    request: (fx) => ({ session: admin(fx) }),
    exportCeiling: { rows: 2_000, bytes: 300_000, ms: 2_000 },
  },
  {
    id: 'm365/microsoft/idle-seats/export',
    family: 'business-units',
    page: 'm365: microsoft idle seats download',
    file: 'server/api/v1/m365/microsoft/idle-seats/export.get.ts',
    load: () => import('../../server/api/v1/m365/microsoft/idle-seats/export.get'),
    request: (fx) => ({ session: admin(fx) }),
    exportCeiling: { rows: 14_000, bytes: 1_500_000, ms: 6_000 },
  },
  {
    id: 'm365/microsoft/limits/export',
    family: 'business-units',
    page: 'm365: microsoft limits download',
    file: 'server/api/v1/m365/microsoft/limits/export.get.ts',
    load: () => import('../../server/api/v1/m365/microsoft/limits/export.get'),
    request: (fx) => ({ session: admin(fx) }),
    monthToDate: true,
    exportCeiling: { rows: 14_000, bytes: 1_500_000, ms: 6_000 },
  },
  {
    id: 'admin/diagnostics/m365',
    family: 'admin-people',
    page: 'm365: diagnostics',
    file: 'server/api/v1/admin/diagnostics/m365.get.ts',
    load: () => import('../../server/api/v1/admin/diagnostics/m365.get'),
    request: (fx) => ({ session: admin(fx) }),
    timeCeilingMs: 1_500,
  },
  {
    id: 'reports/cost-centres/[ccId] (Microsoft lane)',
    peopleList: true,
    family: 'business-units',
    page: 'm365: reports/business-unit',
    file: 'server/api/v1/reports/cost-centres/[ccId].get.ts',
    load: () => import('../../server/api/v1/reports/cost-centres/[ccId].get'),
    request: (fx) => ({ session: admin(fx), query: lastMonth(fx), params: { ccId: fx.largestUnit.id } }),
    timeCeilingMs: 9_000,
  },
  {
    id: 'reports/region/index (Microsoft lane)',
    family: 'region',
    page: 'm365: reports/region',
    file: 'server/api/v1/reports/region/index.get.ts',
    load: () => import('../../server/api/v1/reports/region/index.get'),
    request: (fx) => ({ session: admin(fx), query: oneRegion(fx) }),
  },
  {
    id: 'reports/region/drivers (by person, Microsoft lane)',
    peopleList: true,
    family: 'region',
    page: 'm365: reports/region: people',
    file: 'server/api/v1/reports/region/drivers.get.ts',
    load: () => import('../../server/api/v1/reports/region/drivers.get'),
    request: (fx) => ({ session: admin(fx), query: { ...oneRegion(fx), axis: 'teammate' } }),
  },
  {
    id: 'me/activity (Microsoft lane, heavy person)',
    family: 'my-usage',
    page: 'm365: my activity',
    file: 'server/api/v1/me/activity.get.ts',
    load: () => import('../../server/api/v1/me/activity.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
  },
  {
    id: 'me/sessions/untagged (Microsoft sessions, heavy person)',
    family: 'my-usage',
    page: 'm365: needs tagging',
    file: 'server/api/v1/me/sessions/untagged.get.ts',
    load: () => import('../../server/api/v1/me/sessions/untagged.get'),
    request: (fx) => ({ session: fx.sessions.heavy }),
  },
  {
    id: 'me/projects/[code] (tagged Microsoft sessions)',
    family: 'my-usage',
    page: 'm365: my project',
    file: 'server/api/v1/me/projects/[code]/index.get.ts',
    timeCeilingMs: 1_000,
    explainReads: true,
    load: () => import('../../server/api/v1/me/projects/[code]/index.get'),
    request: (fx) => ({
      session: fx.sessions.heavy,
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
  {
    id: 'reports/project/[code] (Microsoft lane)',
    family: 'region',
    page: 'm365: reports/project',
    statementRatchet: 13,
    file: 'server/api/v1/reports/project/[code].get.ts',
    load: () => import('../../server/api/v1/reports/project/[code].get'),
    request: (fx) => ({
      session: admin(fx),
      query: lastMonth(fx),
      params: { code: fx.people.heavy.projectCode ?? '' },
    }),
  },
]

export const GATED_FILES = [
  'server/api/v1/me/usage.get.ts',
  'server/api/v1/me/usage/tool.get.ts',
  'server/api/v1/me/month.get.ts',
  'server/api/v1/me/months.get.ts',
  'server/api/v1/me/real-cost.get.ts',
  'server/api/v1/me/home.get.ts',
  'server/api/v1/me/sessions/untagged.get.ts',
  'server/api/v1/me/activity/export.get.ts',
  'server/api/v1/me/projects/[code]/team/export.get.ts',
  'server/api/v1/me/projects/[code]/outlook.get.ts',
  'server/api/v1/me/projects/[code]/tool-models.get.ts',
  'server/api/v1/me/projects/[code]/spend-lines.get.ts',
  'server/api/v1/me/recap.get.ts',
  'server/api/v1/me/campaigns.get.ts',
  'server/api/v1/me/projects/[code]/close-out/index.get.ts',
  'server/api/v1/me/projects/[code]/close-out/export.get.ts',
  'server/api/v1/me/projects/[code]/statement/index.get.ts',
  'server/api/v1/me/projects/[code]/statement/export.get.ts',
  'server/api/v1/reports/project/[code]/outlook.get.ts',
  'server/api/v1/admin/users/index.get.ts',
  'server/api/v1/admin/teammates.get.ts',
  'server/api/v1/admin/placement-check/index.get.ts',
  'server/api/v1/me/alert-counts.get.ts',
  'server/api/v1/me/alerts.get.ts',
  'server/api/v1/admin/usage-flags.get.ts',
  'server/api/v1/admin/personal-removal.get.ts',
  'server/api/v1/admin/rate-cards/index.get.ts',
] as const

export const NOT_GATED: Record<string, string> = {
  'server/api/v1/me/projects/[code]/team/ask.post.ts':
    'A write: one inbox notice for one named person on one project, its figures recomputed from the two windows the project page already reads.',
  'server/api/v1/me/recap/dismiss.post.ts':
    'A write: one row for the caller and one month, nothing that grows with people.',
  'server/api/v1/me/recap/seen.post.ts':
    'A write: one row for the caller and one month, nothing that grows with people.',
  'server/api/v1/reports/project/[code]/agents.get.ts':
    "The reports-depth twin of the member route: 404 unless the optional agent cost source is on and the project has a linked agent, one project's rows over at most 12 months, same loader.",
  'server/api/v1/me/projects/[code]/work-items.get.ts':
    "The project page's Cost per work item section, read by the browser after the page's own waves: it returns an empty answer when the project has no spend placed on a work item (the volume fixture has none), and otherwise reads one project's own work-item rows through the page's lane and window.",
  'server/api/v1/me/projects/[code]/work-items/item.get.ts':
    "One work item of one project over the page's window, opened by a click on a row; the volume fixture has no work-item rows, so it answers 404.",
  'server/api/v1/reports/project/[code]/work-items.get.ts':
    "The same Cost per work item section for a viewer whose report grant admits the project rather than a membership; it runs the same reads as the member route after the reports admission, and the volume fixture has no work-item rows, so it returns the empty answer.",
  'server/api/v1/reports/project/[code]/work-items/item.get.ts':
    "One work item for a report-grant viewer, opened by a click on a row; the same read as the member route after the reports admission, and the volume fixture has no work-item rows, so it answers 404.",
  'server/api/v1/me/projects/[code]/agents.get.ts':
    "Answers 404 unless the optional agent cost source is on and the project has a linked agent, which the volume fixture has none of; it reads one project's own rows over at most 12 months, and tests/integration/agent-cost/project-outlook.test.ts holds its statement count to the request ceiling.",
}

export function pageRoutes<R extends { id: string; page: string }>(routes: readonly R[], page: string): R[] {
  const billed = BILLED_PAGES[page]
  return routes.filter((r) => r.page === page || (billed != null && r.page === billed.base && !billed.replaced.includes(r.id)))
}
