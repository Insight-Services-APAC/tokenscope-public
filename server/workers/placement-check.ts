import { consola } from 'consola'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  directoryAttributesOf,
  gatherPlacementEvidence,
  type GetManager,
  type ManagerEdge,
  type PlacementEvidence,
} from '../reconciliation/region-derivation'
import {
  PLACEMENT_CHECK_PASS_LIMIT,
  PLACEMENT_EVIDENCE_BATCH,
  countPlacementCheckRemaining,
  currentPlacementCycle,
  selectPlacementCheckQueue,
  startPlacementCycleIfNoneSince,
  upsertPlacementEvidence,
  upsertPlacementEvidenceBatch,
} from '../reconciliation/placement-check-store'
import { rosterForRun, type DirectoryRoster, type DirectorySource } from '../reconciliation/directory-roster'
import { makePlacementStore } from '../reconciliation/placement-store'
import { cadenceWindowStart, loadOrgSetupSettings } from '../reconciliation/org-setup-store'
import { refreshOpenDecisionCount } from '../reconciliation/org-setup-read'
import {
  getDirectoryUserByMailOrUpnStrict,
  getDirectoryUserByOidStrict,
  getUserManager,
  WORKER_GRAPH_RETRIES,
  type DirectoryUser,
  type GraphCallOptions,
} from '../azure/directory'

type Db = PostgresJsDatabase<typeof schema>

// why(perf): no new person starts after this; the page's request sits behind a front door that answers 504 at about 60 s
export const PLACEMENT_CHECK_BUDGET_MS = 25_000

const ROSTER_PASS_LIMIT = 200_000

const GRAPH_DEADLINE_MS = 35_000

export interface PlacementCheckResult {
  cycleId: string | null
  retryFailed: boolean
  checked: number
  errors: number
  remaining: number
  deadlineHit: boolean
  directory: DirectorySource | 'injected'
}

export async function runPlacementCheck(
  db: Db,
  opts?: {
    retryFailed?: boolean
    lookupByOid?: (oid: string) => Promise<DirectoryUser | null>
    lookupByEmail?: (email: string) => Promise<DirectoryUser | null>
    getManager?: GetManager
    roster?: DirectoryRoster | null
    limit?: number
    budgetMs?: number
    now?: () => number
  },
): Promise<PlacementCheckResult> {
  const retryFailed = opts?.retryFailed === true
  const now = opts?.now ?? Date.now
  const startedAt = now()
  const stopStartingAt = startedAt + (opts?.budgetMs ?? PLACEMENT_CHECK_BUDGET_MS)
  const graph: GraphCallOptions = { retries: WORKER_GRAPH_RETRIES, deadline: startedAt + GRAPH_DEADLINE_MS }
  const injected = opts?.lookupByOid != null || opts?.lookupByEmail != null || opts?.getManager != null
  const roster = injected ? null : opts?.roster !== undefined ? opts.roster : (await rosterForRun(db)).roster
  const askByOid = (oid: string) => getDirectoryUserByOidStrict(oid, graph)
  const askByEmail = (email: string) => getDirectoryUserByMailOrUpnStrict(email, graph)
  const askManager: GetManager = (oid) => getUserManager(oid, graph)
  const lookupByOid =
    opts?.lookupByOid ?? (roster ? async (oid: string) => (roster.has(oid) ? roster.byOid(oid) : await askByOid(oid)) : askByOid)
  const lookupByEmail =
    opts?.lookupByEmail ??
    (roster
      ? async (email: string) => roster.byEmail(email) ?? (roster.hasEmail(email) ? null : await askByEmail(email))
      : askByEmail)
  const getManager: GetManager =
    opts?.getManager ?? (roster ? (oid) => (roster.has(oid) ? roster.getManager(oid) : askManager(oid)) : askManager)

  const result: PlacementCheckResult = {
    cycleId: null,
    retryFailed,
    checked: 0,
    errors: 0,
    remaining: 0,
    deadlineHit: false,
    directory: injected ? 'injected' : roster ? 'roster' : 'per-person',
  }
  const cycle = await currentPlacementCycle(db)
  if (!cycle) return result
  result.cycleId = cycle.id

  const queue = await selectPlacementCheckQueue(db, {
    cycleId: cycle.id,
    retryFailed,
    limit: opts?.limit ?? (roster ? ROSTER_PASS_LIMIT : PLACEMENT_CHECK_PASS_LIMIT),
  })
  const managerCache = new Map<string, ManagerEdge | null>()

  const writeOne = async (item: { teammateId: string; lookup: 'oid' | 'email'; evidence: PlacementEvidence }) => {
    let failed = item.evidence.walkEnd === 'graph-error' || item.evidence.walkEnd === 'not-in-directory'
    try {
      await upsertPlacementEvidence(db, { ...item, cycleId: cycle.id })
      result.checked += 1
    } catch (err) {
      failed = true
      consola.warn('[placement-check] evidence write failed', {
        teammateId: item.teammateId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    if (failed) result.errors += 1
  }
  let pending: { teammateId: string; lookup: 'oid' | 'email'; evidence: PlacementEvidence }[] = []
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return
    const batch = pending
    pending = []
    try {
      await upsertPlacementEvidenceBatch(db, cycle.id, batch)
      result.checked += batch.length
      result.errors += batch.filter(
        (b) => b.evidence.walkEnd === 'graph-error' || b.evidence.walkEnd === 'not-in-directory',
      ).length
    } catch (err) {
      consola.warn('[placement-check] evidence batch failed; writing its people one by one', {
        people: batch.length,
        error: err instanceof Error ? err.message : String(err),
      })
      for (const item of batch) await writeOne(item)
    }
  }

  for (const row of queue) {
    if (now() >= stopStartingAt) {
      result.deadlineHit = true
      break
    }
    const lookup = row.entraOid.startsWith('bill:') ? 'email' : 'oid'
    let evidence: PlacementEvidence
    try {
      const dir = lookup === 'email' ? await lookupByEmail(row.email) : await lookupByOid(row.entraOid)
      evidence = await gatherPlacementEvidence(dir, { getManager, managerCache })
    } catch (err) {
      consola.warn('[placement-check] directory lookup failed', {
        teammateId: row.id,
        error: err instanceof Error ? err.message : String(err),
      })
      evidence = { attributes: directoryAttributesOf(null), chain: [], walkEnd: 'graph-error' }
    }
    if (roster) {
      pending.push({ teammateId: row.id, lookup, evidence })
      if (pending.length >= PLACEMENT_EVIDENCE_BATCH) await flush()
    } else {
      await writeOne({ teammateId: row.id, lookup, evidence })
    }
  }
  await flush()

  result.remaining = await countPlacementCheckRemaining(db, cycle.id)
  return result
}

export interface ScheduledPlacementCheckResult {
  skipped: 'no-top' | null
  cycleStarted: boolean
  pass: PlacementCheckResult | null
  principals: {
    checked: number
    notFound: number
    errors: number
    remaining: number
  }
}

async function activePrincipalOids(db: Db): Promise<string[]> {
  const store = makePlacementStore(db)
  const [leaders, owners] = await Promise.all([store.loadActiveRegionLeaders(), store.loadActiveUnitOwners()])
  const oids = new Set([...leaders.keys(), ...owners.keys()])
  return [...oids].filter((o) => !o.startsWith('bill:') && !o.startsWith('provisional:')).sort()
}

async function runScheduledPlacementCheckPass(
  db: Db,
  opts?: Omit<NonNullable<Parameters<typeof runPlacementCheck>[1]>, 'retryFailed'>,
): Promise<ScheduledPlacementCheckResult> {
  const now = opts?.now ?? Date.now
  const startedAt = now()
  const stopStartingAt = startedAt + (opts?.budgetMs ?? PLACEMENT_CHECK_BUDGET_MS)
  const graph: GraphCallOptions = { retries: WORKER_GRAPH_RETRIES, deadline: startedAt + GRAPH_DEADLINE_MS }
  const injected = opts?.lookupByOid != null || opts?.lookupByEmail != null || opts?.getManager != null
  const roster = injected ? null : opts?.roster !== undefined ? opts.roster : (await rosterForRun(db)).roster
  const askByOid = (oid: string) => getDirectoryUserByOidStrict(oid, graph)
  const lookupByOid =
    opts?.lookupByOid ?? (roster ? async (oid: string) => (roster.has(oid) ? roster.byOid(oid) : await askByOid(oid)) : askByOid)
  const result: ScheduledPlacementCheckResult = {
    skipped: null,
    cycleStarted: false,
    pass: null,
    principals: { checked: 0, notFound: 0, errors: 0, remaining: 0 },
  }

  const settings = await loadOrgSetupSettings(db)
  if (!settings.top) {
    result.skipped = 'no-top'
    return result
  }
  const cycle = await startPlacementCycleIfNoneSince(db, cadenceWindowStart(settings.readCadence, new Date(startedAt)), {
    readCadence: settings.readCadence,
  })
  if (cycle) result.cycleStarted = true

  result.pass = await runPlacementCheck(db, {
    ...opts,
    ...(injected ? { lookupByOid } : { roster }),
    now,
    budgetMs: Math.max(0, stopStartingAt - now()),
  })
  const cycleId = result.pass.cycleId
  if (!cycleId || result.pass.remaining > 0) return result

  const principals = await activePrincipalOids(db)
  const doneRows = await db.execute<{ oid: string }>(sql`
    SELECT oid FROM placement_principal_check WHERE cycle_id = ${cycleId}::uuid`)
  const done = new Set([...doneRows].map((r) => r.oid))
  const due = principals.filter((o) => !done.has(o))
  for (const oid of due) {
    if (now() >= stopStartingAt) break
    let found: boolean
    try {
      found = (await lookupByOid(oid)) != null
    } catch (err) {
      result.principals.errors += 1
      consola.warn('[placement-check] principal lookup failed', {
        oid,
        error: err instanceof Error ? err.message : String(err),
      })
      continue
    }
    await db.execute(sql`
      INSERT INTO placement_principal_check (oid, cycle_id, checked_at, found)
      VALUES (${oid}, ${cycleId}::uuid, clock_timestamp(), ${found})
      ON CONFLICT (oid) DO UPDATE SET
        cycle_id = EXCLUDED.cycle_id, checked_at = EXCLUDED.checked_at, found = EXCLUDED.found`)
    result.principals.checked += 1
    if (!found) result.principals.notFound += 1
  }
  result.principals.remaining = due.length - result.principals.checked
  return result
}

export async function runScheduledPlacementCheck(
  db: Db,
  opts?: Omit<NonNullable<Parameters<typeof runPlacementCheck>[1]>, 'retryFailed'>,
): Promise<ScheduledPlacementCheckResult> {
  const result = await runScheduledPlacementCheckPass(db, opts)
  try {
    const now = opts?.now ?? Date.now
    await refreshOpenDecisionCount(db, { today: new Date(now()).toISOString().slice(0, 10) })
  } catch (err) {
    consola.warn('[placement-check] open decision count not refreshed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return result
}
