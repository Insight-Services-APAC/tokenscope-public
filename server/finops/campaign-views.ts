import { and, asc, desc, eq, gte, isNull, lte, or, sql } from 'drizzle-orm'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { teammate } from '../../drizzle/schema'
import { finopsAnnotation, finopsCampaign, finopsCampaignResult } from '../../drizzle/schema/finops-campaign'
import { CAMPAIGN_MIN_AUDIENCE, LEVER_NAMES } from '../../shared/finops/levers'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import {
  MY_USAGE_DAYS_AFTER_DECISION,
  campaignWindows,
  secondMeasureOf,
  type AudienceRef,
  type CampaignAudience,
  type CampaignClock,
  type CampaignDetailBody,
  type CampaignListBody,
  type CampaignListRow,
  type CampaignResult,
  type CampaignSummary,
  type CheckpointDay,
  type MeasureReading,
  type MyCampaignCard,
  type MyCampaignsBody,
} from '../../shared/finops/campaigns'
import { toCampaignRow, type CampaignRow } from './campaign-rows'
import { campaignMemberCount, campaignsContaining, describeAudience, describeCampaignAudiences } from './campaign-audience'
import { computeInSavepoint } from './campaign-result'
import { readResultBody } from './campaign-result-body'
import { campaignStarted, UNKNOWN_PERSON } from './campaign-store'
import { finopsNotFound } from './guard'

type Db = PostgresJsDatabase<typeof schema>

export const UNKNOWN_AUDIENCE = 'Audience not found'
export const UNREADABLE_RESULT =
  'The stored result of this campaign could not be read, so it is not shown. The nightly update works it out again.'
export const AUDIENCE_GONE =
  "This campaign's audience no longer exists (its region, Business Unit, project or manager was removed), so its result cannot be worked out."
export const NOT_WORKED_OUT = 'The result of this campaign could not be worked out just now. Try again later.'
export const NOT_STORED_BEFORE_ARCHIVE = 'No result was stored before this campaign was archived, so none is shown.'

export function audienceLabel(ref: Pick<AudienceRef, 'kind' | 'id' | 'name' | 'gone'>): string {
  return ref.kind !== 'group' || ref.gone || ref.id === null ? ref.name : `Reporting line of ${ref.name}`
}

function labelled(result: CampaignResult): CampaignResult {
  return { ...result, audience: { ...result.audience, name: audienceLabel(result.audience) } }
}

const isGone = (result: CampaignResult | null): boolean => result?.audience.gone === true

export function campaignClock(clock: ServerClock): CampaignClock {
  return { today: clock.today, settledThrough: clock.settledThrough }
}

export function campaignSummary(
  row: CampaignRow,
  ownerName: string | null,
  clock: CampaignClock,
): CampaignSummary {
  return {
    id: row.id,
    name: row.name,
    ask: row.ask,
    lever: row.lever,
    leverName: LEVER_NAMES[row.lever],
    measure: row.measure,
    secondMeasure: secondMeasureOf(row.lever, row.measure),
    target: { value: row.targetValue, byDay: row.targetDay },
    startDay: row.startDay,
    decisionDay: row.decisionDay,
    audience: row.audience,
    owner: { teammateId: row.ownerTeammateId, name: ownerName ?? UNKNOWN_PERSON },
    locked: campaignStarted(row.startDay, clock.today),
    archivedAt: row.archivedAt,
  }
}

export function latestReading(result: CampaignResult): { day: CheckpointDay; primary: MeasureReading } | null {
  const reached = result.checkpoints.filter((c) => c.reached && c.primary !== null)
  const last = reached[reached.length - 1]
  return last ? { day: last.day, primary: last.primary! } : null
}

export function listRow(
  row: CampaignRow,
  ownerName: string | null,
  cached: CampaignResult | null,
  audience: AudienceRef | null,
  clock: CampaignClock,
): CampaignListRow {
  const usable = isGone(cached) ? null : cached
  const ref = usable?.audience ?? (isGone(cached) ? null : audience)
  return {
    campaign: campaignSummary(row, ownerName, clock),
    audienceName: ref ? audienceLabel(ref) : UNKNOWN_AUDIENCE,
    members: ref?.members ?? null,
    dayIndex: campaignWindows(row.startDay, clock.settledThrough).dayIndex,
    latest: usable ? latestReading(usable) : null,
    computedThrough: usable?.computedThrough ?? null,
  }
}

const ownerName = sql<string | null>`coalesce(nullif(trim(${teammate.displayName}), ''), ${teammate.email})`

function selectCampaigns(db: Db) {
  return db
    .select({ campaign: finopsCampaign, ownerName, body: finopsCampaignResult.body })
    .from(finopsCampaign)
    .leftJoin(teammate, eq(teammate.id, finopsCampaign.ownerTeammateId))
    .leftJoin(finopsCampaignResult, eq(finopsCampaignResult.campaignId, finopsCampaign.id))
}

function readCached(id: string, body: unknown): CampaignResult | null {
  if (body === null || body === undefined) return null
  const result = readResultBody(body)
  if (!result) consola.warn('[finops] campaign result unreadable', { campaignId: id })
  return result
}

export async function campaignList(db: Db, serverClock: ServerClock): Promise<CampaignListBody> {
  const clock = campaignClock(serverClock)
  const rows = await selectCampaigns(db).orderBy(
    desc(finopsCampaign.startDay),
    asc(finopsCampaign.name),
    asc(finopsCampaign.id),
  )
  const campaigns: CampaignListRow[] = []
  const archived: CampaignListRow[] = []
  const parsed = rows.map((hit) => ({ hit, row: toCampaignRow(hit.campaign) }))
  const withCache = parsed.map(({ hit, row }) => ({ hit, row, cached: readCached(row.id, hit.body) }))
  const live = await describeCampaignAudiences(
    db,
    withCache.filter((p) => p.cached === null).map((p) => p.row),
    serverClock.now,
  )
  for (const { hit, row, cached } of withCache) {
    const audience = cached ? null : (live.get(row.id) ?? null)
    const listed = listRow(row, hit.ownerName, cached, audience, clock)
    ;(row.archivedAt === null ? campaigns : archived).push(listed)
  }
  return { clock, campaigns, archived }
}

async function workOut(db: Db, row: CampaignRow, clock: ServerClock): Promise<{ result: CampaignResult | null; unknown: string | null }> {
  try {
    return { result: await computeInSavepoint(db, row, clock), unknown: null }
  } catch (err) {
    consola.warn('[finops] campaign result not worked out', { campaignId: row.id, error: (err as Error).message })
    const ref = await describeAudience(db, row.audience, clock.now)
    return { result: null, unknown: ref === null ? AUDIENCE_GONE : NOT_WORKED_OUT }
  }
}

export async function campaignDetail(db: Db, id: string, serverClock: ServerClock): Promise<CampaignDetailBody> {
  const clock = campaignClock(serverClock)
  const [hit] = await selectCampaigns(db).where(eq(finopsCampaign.id, id)).limit(1)
  if (!hit) finopsNotFound('campaign')
  const row = toCampaignRow(hit.campaign)
  let result: CampaignResult | null
  let unknown: string | null = null
  // why(invariant): an archived campaign is never refreshed, so one archived with no stored result shows none rather than one worked out afresh, which would change on every read.
  if (hit.body === null && row.archivedAt !== null) {
    result = null
    unknown = NOT_STORED_BEFORE_ARCHIVE
  } else if (hit.body === null) {
    ;({ result, unknown } = await workOut(db, row, serverClock))
  } else {
    result = readCached(row.id, hit.body)
    if (!result) unknown = UNREADABLE_RESULT
  }
  if (isGone(result)) {
    result = null
    unknown = AUDIENCE_GONE
  }
  if (result) result = labelled(result)
  const chart = campaignWindows(row.startDay, clock.settledThrough).chart
  const notes = await db
    .select({
      id: finopsAnnotation.id,
      day: finopsAnnotation.day,
      title: finopsAnnotation.title,
      note: finopsAnnotation.note,
      campaignId: finopsAnnotation.campaignId,
      createdBy: finopsAnnotation.createdBy,
      author: ownerName,
    })
    .from(finopsAnnotation)
    .leftJoin(teammate, eq(teammate.id, finopsAnnotation.createdBy))
    .where(
      and(
        or(eq(finopsAnnotation.campaignId, id), isNull(finopsAnnotation.campaignId)),
        gte(finopsAnnotation.day, chart.from),
        lte(finopsAnnotation.day, chart.to),
      ),
    )
    .orderBy(asc(finopsAnnotation.day), asc(finopsAnnotation.createdAt), asc(finopsAnnotation.id))
  return {
    clock,
    campaign: campaignSummary(row, hit.ownerName, clock),
    result,
    resultUnknown: unknown,
    annotations: notes.map((n) => ({
      id: n.id,
      day: n.day,
      title: n.title,
      note: n.note,
      campaignId: n.campaignId,
      createdBy: { teammateId: n.createdBy, name: n.author ?? UNKNOWN_PERSON },
    })),
  }
}

// why(security): My usage names nobody: no owner, and no manager behind a reporting line; only the place the audience is drawn from.
export function myAudienceLabel(audience: CampaignAudience, cached: CampaignResult | null): string {
  const place = cached && cached.audience.kind === audience.kind ? cached.audience.name : null
  switch (audience.kind) {
    case 'organisation':
      return 'Your organisation'
    case 'region':
      return place ? `Your region (${place})` : 'Your region'
    case 'unit':
      return place ? `Your Business Unit (${place})` : 'Your Business Unit'
    case 'project':
      return place ? `Project ${place}` : 'A project you are on'
    case 'group':
      return 'Your reporting line'
  }
}

// why(security): the group's figures pool its members today; under five, one person's could be picked out, so the live count decides, not the count stored with the result.
export function groupWithheld(cached: CampaignResult | null, membersNow: number): MyCampaignCard['groupWithheld'] {
  if (membersNow < CAMPAIGN_MIN_AUDIENCE) return 'under-five'
  return cached === null || isGone(cached) ? 'no-result' : null
}

export function myCampaignCard(
  row: CampaignRow,
  stored: CampaignResult | null,
  membersNow: number,
  clock: CampaignClock,
): MyCampaignCard {
  const windows = campaignWindows(row.startDay, clock.settledThrough)
  const next = windows.checkpoints.find((c) => !c.reached) ?? null
  const cached = isGone(stored) ? null : stored
  const withheld = groupWithheld(cached, membersNow)
  const group =
    cached !== null && withheld === null
      ? {
          baseline: cached.baseline.primary.audience,
          latest: cached.current?.primary.audience.after ?? null,
          latestDay: cached.current?.window.to ?? cached.computedThrough,
        }
      : null
  return {
    id: row.id,
    name: row.name,
    ask: row.ask,
    leverName: LEVER_NAMES[row.lever],
    measure: row.measure,
    target: { value: row.targetValue, byDay: row.targetDay },
    startDay: row.startDay,
    decisionDay: row.decisionDay,
    dayIndex: windows.dayIndex,
    audienceLabel: myAudienceLabel(row.audience, cached),
    group,
    groupWithheld: withheld,
    nextCheckpoint: next ? { day: next.day, date: next.date } : null,
  }
}

export async function myCampaigns(db: Db, teammateId: string, serverClock: ServerClock): Promise<MyCampaignsBody> {
  const clock = campaignClock(serverClock)
  const rows = await db
    .select({
      campaign: finopsCampaign,
      body: finopsCampaignResult.body,
      members: campaignMemberCount('finops_campaign', serverClock.now),
    })
    .from(finopsCampaign)
    .leftJoin(finopsCampaignResult, eq(finopsCampaignResult.campaignId, finopsCampaign.id))
    .where(
      and(
        isNull(finopsCampaign.archivedAt),
        gte(finopsCampaign.decisionDay, shiftUtcDay(clock.today, -MY_USAGE_DAYS_AFTER_DECISION)),
        sql`${finopsCampaign.id} IN (${campaignsContaining(teammateId, serverClock.now)})`,
      ),
    )
    .orderBy(desc(finopsCampaign.startDay), asc(finopsCampaign.name), asc(finopsCampaign.id))
  return {
    clock,
    campaigns: rows.map((hit) => {
      const row = toCampaignRow(hit.campaign)
      return myCampaignCard(row, readCached(row.id, hit.body), Number(hit.members), clock)
    }),
  }
}
