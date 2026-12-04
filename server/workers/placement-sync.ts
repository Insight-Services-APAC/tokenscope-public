import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { makePlacementStore } from '../reconciliation/placement-store'
import {
  decideBillHome,
  provisionAndPlace,
  type PlaceOutcome,
  type PlacementDerivation,
  type PlacementStore,
} from '../reconciliation/placement-service'
import { createBillTeammatesAndReplay, type NewBillPerson } from '../reconciliation/placement-bulk'
import { rosterForRun, rosterReadProgress, rosterRefreshError, type DirectorySource, type RosterRefreshOutcome } from '../reconciliation/directory-roster'
import { derivePlacement, makeChainCaches, type GetManager } from '../reconciliation/region-derivation'
import {
  getUserManager,
  getDirectoryUserByMailOrUpnStrict,
  WORKER_GRAPH_RETRIES,
  type DirectoryUser,
  type GraphCallOptions,
} from '../azure/directory'
import { describeError } from '../utils/redact-probe-error'

type Db = PostgresJsDatabase<typeof schema>

export const PLACEMENT_SYNC_BUDGET_MS = 150_000

const PER_PERSON_LIMIT = 500
const ROSTER_LIMIT = 200_000
export const BULK_PLACEMENT_CHUNK = 1_000

export function storeForRun(store: PlacementStore): PlacementStore {
  const once = <T>(load: () => Promise<T>): (() => Promise<T>) => {
    let held: Promise<T> | null = null
    return () => {
      if (!held) {
        held = load()
        held.catch(() => {
          held = null
        })
      }
      return held
    }
  }
  const candidates = once(() => store.loadCostOwningCandidates())
  const globalNode = once(() => store.unplacedOrgUnitId())
  const regionNodes = new Map<string, () => Promise<string>>()
  return {
    ...store,
    loadCostOwningCandidates: candidates,
    unplacedOrgUnitId: globalNode,
    unplacedOrgUnitIdForRegion: (regionId: string) => {
      let node = regionNodes.get(regionId)
      if (!node) {
        node = once(() => store.unplacedOrgUnitIdForRegion(regionId))
        regionNodes.set(regionId, node)
      }
      return node()
    },
  }
}

export interface PlacementSyncResult {
  emailsConsidered: number
  provisioned: number
  placed: number
  errors: number
  viaCostCentre: number
  viaUnit: number
  viaUnitRule: number
  viaAttribute: number
  byAttribute: Record<string, number>
  viaManager: number
  viaBillingRegion: number
  fellToGlobal: number
  conflicts: number
  deadlineHit: boolean
  directory: DirectorySource | 'injected'
  rosterRefresh: RosterRefreshOutcome['status'] | null
  rosterRefreshError: string | null
  rosterReadProgress: string | null
  bulkCreated: number
  bulkMs: { decide: number; create: number; replay: number }
}

export async function runPlacementSync(
  db: Db,
  opts?: {
    lookupDirectory?: (email: string) => Promise<DirectoryUser | null>
    getManager?: GetManager
    limit?: number
    budgetMs?: number
    now?: () => number
  },
): Promise<PlacementSyncResult> {
  const now = opts?.now ?? Date.now
  const deadline = now() + (opts?.budgetMs ?? PLACEMENT_SYNC_BUDGET_MS)
  const graph: GraphCallOptions = { retries: WORKER_GRAPH_RETRIES, deadline }
  const injected = opts?.lookupDirectory != null || opts?.getManager != null
  const run = injected ? null : await rosterForRun(db, { refresh: true, call: graph })
  const roster = run?.roster ?? null
  if (run?.refresh?.status === 'failed') {
    console.warn(
      `[placement-sync] the directory roster could not be read again (${run.refresh.error}); using ${
        roster ? `the one read ${roster.readAt.toISOString()}` : 'one directory call per person'
      }`,
    )
  }
  const limit = opts?.limit ?? (roster ? ROSTER_LIMIT : PER_PERSON_LIMIT)
  // why(perf): drain oldest-first to match the pending_placement_unplaced index on first_seen_at; alphabetical order would starve late identities under backlog
  const rows = await db.execute<{ email: string }>(sql`
    SELECT lower(identity_email) AS email
    FROM pending_placement
    WHERE placed_at IS NULL
    GROUP BY lower(identity_email)
    ORDER BY min(first_seen_at)
    LIMIT ${limit}`)

  const store = roster ? storeForRun(makePlacementStore(db)) : makePlacementStore(db)

  // why(perf): the curated maps and the manager/region caches are built once per run and shared across every person
  const rules = await store.loadDirectoryRegionRules()
  const leaderMap = await store.loadActiveRegionLeaders()
  const unitOwnerMap = await store.loadActiveUnitOwners()
  const caches = makeChainCaches()
  const askManager: GetManager = (oid) => getUserManager(oid, graph)
  const askDirectory = (email: string) => getDirectoryUserByMailOrUpnStrict(email, graph)
  const getManager: GetManager =
    opts?.getManager ?? (roster ? (oid) => (roster.has(oid) ? roster.getManager(oid) : askManager(oid)) : askManager)
  const lookupDirectory =
    opts?.lookupDirectory ??
    (roster
      ? async (email: string) => roster.byEmail(email) ?? (roster.hasEmail(email) ? null : await askDirectory(email))
      : askDirectory)
  const derivePlacementForRun = (dir: DirectoryUser): Promise<PlacementDerivation> =>
    derivePlacement(dir, { rules, unitOwnerMap, leaderMap, getManager, caches })

  const result: PlacementSyncResult = {
    emailsConsidered: rows.length,
    provisioned: 0,
    placed: 0,
    errors: 0,
    viaCostCentre: 0,
    viaUnit: 0,
    viaUnitRule: 0,
    viaAttribute: 0,
    byAttribute: {},
    viaManager: 0,
    viaBillingRegion: 0,
    fellToGlobal: 0,
    conflicts: 0,
    deadlineHit: false,
    directory: injected ? 'injected' : (run?.source ?? 'per-person'),
    rosterRefresh: run?.refresh?.status ?? null,
    rosterRefreshError: rosterRefreshError(run?.refresh),
    rosterReadProgress: rosterReadProgress(run?.refresh),
    bulkCreated: 0,
    bulkMs: { decide: 0, create: 0, replay: 0 },
  }
  const count = (
    r: Pick<PlaceOutcome, 'created' | 'placed' | 'homed' | 'placedVia' | 'placedAttribute' | 'placedConflict'>,
  ): void => {
    if (r.created) result.provisioned += 1
    if (r.placed) result.placed += 1
    if (r.homed) {
      if (r.placedVia === 'cost-centre') result.viaCostCentre += 1
      else if (r.placedVia === 'unit') result.viaUnit += 1
      else if (r.placedVia === 'unit-rule') {
        result.viaUnitRule += 1
        if (r.placedAttribute) result.byAttribute[r.placedAttribute] = (result.byAttribute[r.placedAttribute] ?? 0) + 1
        if (r.placedConflict) result.conflicts += 1
      } else if (r.placedVia === 'attribute') {
        result.viaAttribute += 1
        if (r.placedAttribute) result.byAttribute[r.placedAttribute] = (result.byAttribute[r.placedAttribute] ?? 0) + 1
        if (r.placedConflict) result.conflicts += 1
      } else if (r.placedVia === 'manager') result.viaManager += 1
      else if (r.placedVia === 'billing-region') result.viaBillingRegion += 1
      else result.fellToGlobal += 1
    }
  }

  let onePerPerson: string[] = [...rows].map((r) => r.email)
  if (roster && onePerPerson.length > 0) {
    const emails = onePerPerson
    const known = await db.execute<{ email: string }>(sql`
      SELECT DISTINCT lower(t.email) AS email FROM teammate t
       WHERE NOT t.provisional AND lower(t.email) = ANY(${sql.param(emails)}::text[])`)
    const hasTeammate = new Set([...known].map((r) => r.email))
    onePerPerson = emails.filter((e) => hasTeammate.has(e))
    const fresh = emails.filter((e) => !hasTeammate.has(e))
    for (let i = 0; i < fresh.length; i += BULK_PLACEMENT_CHUNK) {
      if (now() >= deadline) {
        result.deadlineHit = true
        break
      }
      const chunk = fresh.slice(i, i + BULK_PLACEMENT_CHUNK)
      const people: NewBillPerson[] = []
      const decideStartedAt = performance.now()
      for (const email of chunk) {
        try {
          const dir = roster.byEmail(email)
          if (!dir && !roster.hasEmail(email)) {
            onePerPerson.push(email)
            continue
          }
          people.push({ email, dir, home: await decideBillHome(dir, { store, derivePlacement: derivePlacementForRun }) })
        } catch {
          onePerPerson.push(email)
        }
      }
      result.bulkMs.decide += Math.round(performance.now() - decideStartedAt)
      try {
        const done = await createBillTeammatesAndReplay(db, people)
        result.bulkMs.create += done.ms.create
        result.bulkMs.replay += done.ms.replay
        for (const person of people) {
          if (!done.created.has(person.email)) continue
          result.bulkCreated += 1
          count({
            created: true,
            placed: person.home.placed,
            homed: true,
            placedVia: person.home.placedVia,
            placedAttribute: person.home.placedAttribute,
            placedConflict: person.home.placedConflict,
          })
        }
        onePerPerson.push(...done.skipped)
      } catch (err) {
        console.warn(`[placement-sync] bulk placement of ${people.length} people failed; placing them one by one: ${describeError(err)}`)
        onePerPerson.push(...people.map((person) => person.email))
      }
    }
  }

  for (const email of onePerPerson) {
    if (now() >= deadline) {
      result.deadlineHit = true
      break
    }
    try {
      count(
        await provisionAndPlace(email, {
          store,
          lookupDirectory,
          derivePlacement: derivePlacementForRun,
        }),
      )
    } catch (err) {
      result.errors += 1
      console.warn(`[placement-sync] ${email}: ${describeError(err)}`)
    }
  }
  return result
}
