import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { finopsCampaign, finopsCampaignResult } from '../../drizzle/schema/finops-campaign'
import { campaignWindows, type CampaignResult } from '../../shared/finops/campaigns'
import type { MeasuredSavings, ProjectCampaign } from '../../shared/finops/opportunities'
import type { ServerClock } from '../../shared/reports/clock'
import { WHOLE_ORGANISATION } from './campaign-audience'
import { readResultBody } from './campaign-result-body'

type Db = PostgresJsDatabase<typeof schema>

export function latestAvoided(result: Pick<CampaignResult, 'checkpoints'>): { day: number; usdPerMonth: number } | null {
  const reached = result.checkpoints.filter((c) => c.reached)
  const last = reached[reached.length - 1]
  if (!last || last.primary === null || last.avoidedUsdPerMonth === null || last.avoidedUsdPerMonth <= 0) return null
  return { day: last.day, usdPerMonth: last.avoidedUsdPerMonth }
}

// why(invariant): two campaigns can count the same person's spend, so their savings are never added; the largest is quoted with how many there are.
export function largestMeasured(rows: { id: string; name: string; result: CampaignResult | null }[]): MeasuredSavings | null {
  const measured = rows.flatMap((r) => {
    const avoided = r.result && !r.result.audience.gone ? latestAvoided(r.result) : null
    return avoided ? [{ campaignId: r.id, name: r.name, ...avoided }] : []
  })
  if (!measured.length) return null
  const largest = measured.reduce((a, b) => (b.usdPerMonth > a.usdPerMonth ? b : a))
  return { campaigns: measured.length, largest }
}

export async function measuredSavings(db: Db): Promise<MeasuredSavings | null> {
  const rows = await db
    .select({ id: finopsCampaign.id, name: finopsCampaign.name, body: finopsCampaignResult.body })
    .from(finopsCampaign)
    .innerJoin(finopsCampaignResult, eq(finopsCampaignResult.campaignId, finopsCampaign.id))
    .where(isNull(finopsCampaign.archivedAt))
    .orderBy(asc(finopsCampaign.name), asc(finopsCampaign.id))
  return largestMeasured(
    rows.map((r) => {
      const result = readResultBody(r.body)
      if (!result) consola.warn('[finops] campaign result unreadable', { campaignId: r.id })
      return { id: r.id, name: r.name, result }
    }),
  )
}

// why(invariant): org_unit paths are unique only per region, so the Business Unit match is clamped to one region, as the audience rule is. A reporting line is a set of people, not a place a project sits in, so it is never listed here.
export async function campaignsOverProject(db: Db, projectId: string, clock: ServerClock): Promise<ProjectCampaign[]> {
  const rows = await db
    .select({
      id: finopsCampaign.id,
      name: finopsCampaign.name,
      startDay: finopsCampaign.startDay,
      decisionDay: finopsCampaign.decisionDay,
      kind: finopsCampaign.audienceKind,
      place: sql<string | null>`CASE ${finopsCampaign.audienceKind}
        WHEN 'region' THEN (SELECT r.display_name FROM region r WHERE r.id = ${finopsCampaign.audienceRegionId})
        WHEN 'unit' THEN (SELECT u.display_name FROM org_unit u WHERE u.id = ${finopsCampaign.audienceUnitId}) END`,
    })
    .from(finopsCampaign)
    .where(
      and(
        isNull(finopsCampaign.archivedAt),
        sql`${finopsCampaign.decisionDay} >= ${clock.today}::date`,
        sql`EXISTS (
          SELECT 1 FROM project p
           WHERE p.id = ${projectId}::uuid
             AND (${finopsCampaign.audienceKind} = 'organisation'
               OR ${finopsCampaign.audienceProjectId} = p.id
               OR ${finopsCampaign.audienceRegionId} = p.region_id
               OR EXISTS (SELECT 1 FROM org_unit au JOIN org_unit pu ON pu.path <@ au.path AND pu.region_id = au.region_id
                           WHERE au.id = ${finopsCampaign.audienceUnitId} AND pu.id = p.cost_owning_unit_id
                             AND (au.retired_at IS NULL OR au.retired_at > ${clock.now}::timestamptz))))`,
      ),
    )
    .orderBy(desc(finopsCampaign.startDay), asc(finopsCampaign.name), asc(finopsCampaign.id))
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    startDay: r.startDay,
    dayIndex: campaignWindows(r.startDay, clock.settledThrough).dayIndex,
    audience: r.kind === 'project' ? 'This project' : r.kind === 'organisation' ? WHOLE_ORGANISATION : (r.place ?? 'Audience not found'),
  }))
}
