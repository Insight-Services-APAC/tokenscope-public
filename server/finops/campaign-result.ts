import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  LEVER_FINDING,
  campaignWindows,
  type CampaignResult,
  type CheckpointDay,
} from '../../shared/finops/campaigns'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { fetchCatalog, type CatalogEntry } from '../usage/insights'
import { audienceMemberIds, countRestOfOrganisation, resolveAudience } from './campaign-audience'
import {
  fetchAudienceRateLines,
  fetchCampaignUsage,
  fetchPendingAudience,
  fetchPeopleChanged,
  fetchRemainingPotential,
  type GuardrailWindow,
} from './campaign-data'
import {
  buildCampaignResult,
  currentWindow,
  hasPendingPeople,
  showsReference,
  type CampaignFacts,
  type CheckpointFacts,
} from './campaign-measures'
import { readResultBody } from './campaign-result-body'
import { listCampaignRows, lockCampaignRow, sameResultInputs, type CampaignRow } from './campaign-rows'
import { failureClass } from '../workers/copilot-pool-bill'
import { latestLeverDay } from './opportunities'
import { snapshotPerson } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

const BASELINE_KEY = 'baseline'
const CURRENT_KEY = 'current'
const BACKFILL_BATCH = 200

// why(invariant): every window comes from campaignWindows over the server clock's last settled day, so a still-filling day is never read and a checkpoint is worked out only once its day has settled.
export async function computeCampaignResult(db: Db, row: CampaignRow, clock: ServerClock): Promise<CampaignResult> {
  const windows = campaignWindows(row.startDay, clock.settledThrough)
  const resolved = await resolveAudience(db, row.audience, clock.now)
  const facts: CampaignFacts = {
    lever: row.lever,
    measure: row.measure,
    targetValue: row.targetValue,
    startDay: row.startDay,
    clock,
    audienceKind: row.audience.kind,
    audience: resolved?.ref ?? null,
    restMembers: null,
    catalog: [],
    usage: null,
    checkpoints: new Map(),
    remaining: null,
    guardrail: {
      activePeopleWeeks: { baseline: null, current: null },
      baselineDevelopers: null,
    },
  }
  if (!resolved || resolved.ref.members === 0 || windows.shownThrough === null) return buildCampaignResult(facts)

  const members = audienceMemberIds(row.audience, clock.now)
  const restMembers =
    row.audience.kind === 'organisation' ? null : await countRestOfOrganisation(db, row.audience, clock.now)
  const current = currentWindow(windows)
  const weeks: GuardrailWindow[] = [
    ...(windows.baselineComplete ? [{ key: BASELINE_KEY, range: windows.baseline }] : []),
    ...(current ? [{ key: CURRENT_KEY, range: current }] : []),
  ]
  const leverDay = await latestLeverDay(db, clock.settledThrough)
  const [catalog, usage, remaining] = await Promise.all([
    fetchCatalog(db),
    fetchCampaignUsage(
      db,
      members,
      showsReference(row.audience.kind, restMembers),
      { from: windows.chart.from, to: windows.shownThrough },
      weeks,
    ),
    leverDay ? fetchRemainingPotential(db, members, row.lever, leverDay) : Promise.resolve(null),
  ])

  const checkpoints = new Map<CheckpointDay, CheckpointFacts>()
  const beforeDay = shiftUtcDay(row.startDay, -1)
  for (const c of windows.checkpoints) {
    if (!c.reached) continue
    const [linesByScope, peopleChanged] = await Promise.all([
      fetchAudienceRateLines(db, members, c.date),
      fetchPeopleChanged(db, members, LEVER_FINDING[row.lever], beforeDay, c.date),
    ])
    checkpoints.set(c.day, { linesByScope, peopleChanged })
  }

  return buildCampaignResult({
    ...facts,
    restMembers,
    catalog,
    usage: { audience: usage.audience, rest: usage.rest },
    checkpoints,
    remaining,
    guardrail: {
      activePeopleWeeks: {
        baseline: usage.activePeopleWeeks.get(BASELINE_KEY) ?? null,
        current: usage.activePeopleWeeks.get(CURRENT_KEY) ?? null,
      },
      baselineDevelopers: usage.activePeople.get(BASELINE_KEY) ?? null,
    },
  })
}

// why(invariant): a failed computation must not abort the caller's transaction, so it runs in a savepoint and nothing it wrote is kept.
export function computeInSavepoint(db: Db, row: CampaignRow, clock: ServerClock): Promise<CampaignResult> {
  return db.transaction((sp) => computeCampaignResult(sp as unknown as Db, row, clock))
}

export async function readCampaignResult(db: Db, campaignId: string): Promise<CampaignResult | null> {
  const [row] = [
    ...(await db.execute<{ body: unknown }>(sql`
      SELECT body FROM finops_campaign_result WHERE campaign_id = ${campaignId}::uuid`)),
  ]
  return row ? readResultBody(row.body) : null
}

export async function storeCampaignResult(db: Db, campaignId: string, result: CampaignResult): Promise<void> {
  await db.execute(sql`
    INSERT INTO finops_campaign_result (campaign_id, computed_through, computed_at, body)
    VALUES (${campaignId}::uuid, ${result.computedThrough}::date, ${result.computedAt}::timestamptz, ${JSON.stringify(result)}::jsonb)
    ON CONFLICT (campaign_id) DO UPDATE
      SET computed_through = EXCLUDED.computed_through,
          computed_at = EXCLUDED.computed_at,
          body = EXCLUDED.body`)
}

function peopleChangedDays(row: CampaignRow, clock: ServerClock): string[] {
  const windows = campaignWindows(row.startDay, clock.settledThrough)
  const reached = windows.checkpoints.filter((c) => c.reached).map((c) => c.date)
  return reached.length ? [shiftUtcDay(row.startDay, -1), ...reached] : []
}

// why(invariant): the F1 rows people changed is read from are written for the audience's pending people on the day before the start and on each reached checkpoint day, by F1's own snapshot, and only while the run has time left.
async function backfillPeopleChanged(
  db: Db,
  row: CampaignRow,
  clock: ServerClock,
  deadlineMs: number,
  catalog: CatalogEntry[],
  failed: Set<string>,
): Promise<number> {
  const members = audienceMemberIds(row.audience, clock.now)
  let written = 0
  for (const day of peopleChangedDays(row, clock)) {
    const skip = new Set([...failed].filter((k) => k.startsWith(`${day}|`)).map((k) => k.slice(day.length + 1)))
    for (;;) {
      const batch = await fetchPendingAudience(db, members, day, BACKFILL_BATCH, skip)
      if (!batch.length) break
      for (const teammateId of batch) {
        if (Date.now() >= deadlineMs) return written
        try {
          await snapshotPerson(db, teammateId, day, catalog)
          written += 1
        } catch (err) {
          failed.add(`${day}|${teammateId}`)
          skip.add(teammateId)
          console.error('[finops-levers] campaign backfill failed', {
            campaignId: row.id,
            teammateId,
            day,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }
  }
  return written
}

interface CachedRow extends Record<string, unknown> {
  campaign_id: string
  computed_through: string
  body: unknown
}

// why(invariant): the result is stored only while the campaign row, locked until the write commits, is live and still has the inputs it was computed from, so a refresh never overwrites an edit or an archive made while it ran.
export async function storeIfCurrent(db: Db, computedFrom: CampaignRow, result: CampaignResult): Promise<boolean> {
  return await db.transaction(async (tx) => {
    const now = await lockCampaignRow(tx as unknown as Db, computedFrom.id)
    if (!now || now.archivedAt !== null || !sameResultInputs(now, computedFrom)) return false
    await storeCampaignResult(tx as unknown as Db, computedFrom.id, result)
    return true
  })
}

// why(invariant): an archived campaign keeps the last result it was given, so it is never refreshed; a live one is refreshed when its cache is behind the last settled day or still waits on people changed.
export async function refreshCampaignResults(
  db: Db,
  clock: ServerClock,
  deadlineMs: number,
): Promise<{ refreshed: number; peopleSnapshotted: number; campaignsFailed: number; firstFailure?: string }> {
  const rows = (await listCampaignRows(db)).filter((r) => r.archivedAt === null)
  if (!rows.length) return { refreshed: 0, peopleSnapshotted: 0, campaignsFailed: 0 }
  const cached = new Map(
    [
      ...(await db.execute<CachedRow>(sql`
        SELECT r.campaign_id::text AS campaign_id, r.computed_through::text AS computed_through, r.body
          FROM finops_campaign_result r
          JOIN finops_campaign c ON c.id = r.campaign_id
         WHERE c.archived_at IS NULL`)),
    ].map((r) => [r.campaign_id, r]),
  )
  const usable = (id: string) => {
    const c = cached.get(id)
    const body = c ? readResultBody(c.body) : null
    return c && body ? { through: c.computed_through, body } : null
  }
  const due = rows
    .map((r) => ({ row: r, cache: usable(r.id) }))
    .filter(({ cache }) => !cache || cache.through < clock.settledThrough || hasPendingPeople(cache.body))
    .sort((a, b) => (a.cache?.through ?? '').localeCompare(b.cache?.through ?? ''))
    .map(({ row }) => row)
  const catalog = await fetchCatalog(db)
  const failed = new Set<string>()
  let refreshed = 0
  let peopleSnapshotted = 0
  let campaignsFailed = 0
  let firstFailure: string | undefined
  for (const row of due) {
    if (Date.now() >= deadlineMs) break
    const failedBefore = failed.size
    try {
      peopleSnapshotted += await backfillPeopleChanged(db, row, clock, deadlineMs, catalog, failed)
      if (failed.size > failedBefore) {
        campaignsFailed += 1
        firstFailure ??= `Campaign ${row.name}: ${failed.size - failedBefore} person-days could not be written`
      }
      if (Date.now() >= deadlineMs) break
      const result = await computeCampaignResult(db, row, clock)
      if (Date.now() >= deadlineMs) break
      if (await storeIfCurrent(db, row, result)) refreshed += 1
    } catch (err) {
      if (failed.size === failedBefore) campaignsFailed += 1
      firstFailure ??= `Campaign ${row.name}: ${failureClass(err)}`
      console.error('[finops-levers] campaign refresh failed', {
        campaignId: row.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return { refreshed, peopleSnapshotted, campaignsFailed, firstFailure }
}
