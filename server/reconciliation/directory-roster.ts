import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { restoreRemovedFromRoster } from '../identity/removed-person'
import { ROSTER_LOCK } from './roster-lock'
import {
  GraphHttpError,
  isDirectoryTimeUp,
  isTransientGraphFailure,
  listDirectoryRoster,
  ROSTER_MAX_PAGES,
  ROSTER_PAGE_SIZE_MAX,
  ROSTER_PAGE_SIZE_MIN,
  ROSTER_PAGE_TIMEOUT_MS,
  type DirectoryRosterEntry,
  type DirectoryRosterRead,
  type DirectoryRosterReadOptions,
  type DirectoryUser,
  type GraphCallOptions,
} from '../azure/directory'
import { DIRECTORY_READ_REFRESH_HOURS } from '../../shared/admin/directory-read-health'
import type { GetManager, ManagerEdge } from './region-derivation'
import { describeError } from '../utils/redact-probe-error'
import { wasCutByDeadline } from '../utils/resilient-fetch'

type Db = PostgresJsDatabase<typeof schema>

export const ROSTER_REFRESH_AFTER_HOURS = DIRECTORY_READ_REFRESH_HOURS

export const ROSTER_READ_BUDGET_MS = 120_000

export const ROSTER_RETRY_AFTER_MINUTES = 120

export const ROSTER_MIN_SHARE_OF_PREVIOUS = 0.8

export const ROSTER_USABLE_HOURS = 72

export const ROSTER_PENDING_MAX_HOURS = 12

const ROSTER_CLAIM_SLACK_MS = 300_000

const ROSTER_WRITE_BATCH = 2_000


interface RosterRow extends Record<string, unknown> {
  oid: string
  mail: string | null
  upn: string | null
  display_name: string
  guest: boolean
  department: string | null
  company_name: string | null
  country: string | null
  office_location: string | null
  state: string | null
  cost_center: string | null
  manager_oid: string | null
  manager_email: string | null
  manager_name: string | null
  assigned_sku_ids: string[] | null
  job_title: string | null
  division: string | null
}

function toRow(e: DirectoryRosterEntry): RosterRow {
  return {
    oid: e.user.oid,
    mail: e.user.mail,
    upn: e.user.upn,
    display_name: e.user.displayName,
    guest: e.guest,
    department: e.user.department,
    company_name: e.user.companyName,
    country: e.user.country,
    office_location: e.user.officeLocation,
    state: e.user.state,
    cost_center: e.user.costCenter,
    manager_oid: e.manager?.oid ?? null,
    manager_email: e.manager?.email ?? null,
    manager_name: e.manager?.name ?? null,
    assigned_sku_ids: e.skuIds,
    job_title: e.user.jobTitle,
    division: e.user.division,
  }
}

function toDirectoryUser(r: RosterRow): DirectoryUser {
  return {
    oid: r.oid,
    email: r.mail ?? r.upn ?? '',
    mail: r.mail,
    upn: r.upn,
    displayName: r.display_name,
    department: r.department,
    jobTitle: r.job_title ?? null,
    companyName: r.company_name,
    country: r.country,
    officeLocation: r.office_location,
    state: r.state,
    costCenter: r.cost_center,
    division: r.division ?? null,
  }
}

// why(invariant): the one rule for matching an email to a directory person, so placement (in memory, byEmail below) and the reporting-line lens (SQL, rosterEmailMatchSql) cannot drift: trim and lower-case, must hold an @, guests never match, and the address must belong to exactly one person across mail and sign-in name together; two or more is no match, never a guess.
// why(invariant): exactly the blanks rosterEmailKeySql strips (space, tab, CR, LF), not String.trim's wider set, so the two keys are equal for every input.
const EMAIL_BLANKS = /^[ \t\r\n]+|[ \t\r\n]+$/g
export function rosterEmailKey(email: string): string | null {
  const e = email.replace(EMAIL_BLANKS, '').toLowerCase()
  return e && e.includes('@') ? e : null
}

// why(invariant): the SQL spelling of rosterEmailKey's normalisation, for the blanks that occur in real addresses (space, tab, CR, LF); the lens tier and the My usage candidate branch both use it, so they cannot differ.
export function rosterEmailKeySql(emailExpr: string): string {
  return `lower(btrim(${emailExpr}, E' \\t\\r\\n'))`
}

// why(perf): the SQL form of rosterEmailKey/byEmail, an indexed probe (directory_roster_mail_idx, directory_roster_upn_idx hold lower-cased values, migration 0184) that stops at a second hit; evaluated only where the caller's earlier tiers found nothing.
export function rosterEmailMatchSql(emailExpr: string): string {
  return `(SELECT min(x.oid)
             FROM (SELECT ${rosterEmailKeySql(emailExpr)} AS k) q,
                  LATERAL (SELECT d.oid FROM directory_roster d
                            WHERE strpos(q.k, '@') > 0 AND NOT d.guest AND (d.mail = q.k OR d.upn = q.k)
                            LIMIT 2) x
            HAVING count(*) = 1)`
}

export interface DirectoryRoster {
  readAt: Date
  users: number
  byOid(oid: string): DirectoryUser | null
  byEmail(email: string): DirectoryUser | null
  getManager: GetManager
  has(oid: string): boolean
  hasEmail(email: string): boolean
}

export function rosterFromEntries(entries: readonly DirectoryRosterEntry[], readAt: Date): DirectoryRoster {
  return rosterFromRows(entries.map(toRow), readAt)
}

function rosterFromRows(rows: readonly RosterRow[], readAt: Date): DirectoryRoster {
  const byOid = new Map<string, RosterRow>()
  const byEmail = new Map<string, Set<string>>()
  const addresses = new Set<string>()
  for (const r of rows) {
    byOid.set(r.oid, r)
    for (const key of [r.mail, r.upn]) {
      if (!key) continue
      addresses.add(key)
      if (r.guest) continue
      const set = byEmail.get(key)
      if (set) set.add(r.oid)
      else byEmail.set(key, new Set([r.oid]))
    }
  }
  return {
    readAt,
    users: rows.length,
    has: (oid) => byOid.has(oid),
    hasEmail: (email) => addresses.has(email.trim().toLowerCase()),
    byOid(oid) {
      const r = byOid.get(oid)
      return r && !r.guest ? toDirectoryUser(r) : null
    },
    byEmail(email) {
      const e = rosterEmailKey(email)
      if (!e) return null
      const hits = byEmail.get(e)
      if (!hits || hits.size !== 1) return null
      return toDirectoryUser(byOid.get([...hits][0]!)!)
    },
    getManager(oid): Promise<ManagerEdge | null> {
      const r = byOid.get(oid)
      return Promise.resolve(
        r?.manager_oid ? { oid: r.manager_oid, email: r.manager_email, name: r.manager_name } : null,
      )
    },
  }
}

export interface RosterState {
  readAt: Date | null
  users: number
  pages: number
  attemptedAt: Date | null
  attemptError: string | null
  pageSize: number
  pending: PendingRead | null
}

export interface PendingRead {
  nextLink: string
  startedAt: Date
  pages: number
  users: number
  ms: number
}

export async function loadRosterState(db: Pick<Db, 'execute'>): Promise<RosterState> {
  const [row] = [
    ...(await db.execute<{
      read_at: string | null
      users: number
      pages: number
      attempted_at: string | null
      attempt_error: string | null
      page_size: number
      pending_next_link: string | null
      pending_started_at: string | null
      pending_pages: number
      pending_users: number
      pending_ms: string | number
    }>(sql`
      SELECT read_at::text AS read_at, users, pages, attempted_at::text AS attempted_at, attempt_error,
             page_size, pending_next_link, pending_started_at::text AS pending_started_at, pending_pages,
             pending_users, pending_ms
        FROM directory_roster_read`)),
  ]
  return {
    readAt: row?.read_at ? new Date(row.read_at) : null,
    users: Number(row?.users ?? 0),
    pages: Number(row?.pages ?? 0),
    attemptedAt: row?.attempted_at ? new Date(row.attempted_at) : null,
    attemptError: row?.attempt_error ?? null,
    pageSize: Number(row?.page_size ?? ROSTER_PAGE_SIZE_MAX),
    pending:
      row?.pending_next_link && row.pending_started_at
        ? {
            nextLink: row.pending_next_link,
            startedAt: new Date(row.pending_started_at),
            pages: Number(row.pending_pages),
            users: Number(row.pending_users),
            ms: Number(row.pending_ms),
          }
        : null,
  }
}

export async function loadDirectoryRoster(
  db: Pick<Db, 'execute'>,
  opts: { now?: () => number; usableHours?: number } = {},
): Promise<DirectoryRoster | null> {
  const state = await loadRosterState(db)
  if (!state.readAt) return null
  const now = (opts.now ?? Date.now)()
  if (now - state.readAt.getTime() > (opts.usableHours ?? ROSTER_USABLE_HOURS) * 3_600_000) return null
  const rows = await db.execute<RosterRow>(sql`
    SELECT oid, mail, upn, display_name, guest, department, company_name, country, office_location, state,
           cost_center, manager_oid, manager_email, manager_name, job_title, division
      FROM directory_roster`)
  return rosterFromRows([...rows], state.readAt)
}

export interface RosterReadProgress {
  pages: number
  users: number
  elapsedMs: number
}

export type RosterReadLimit = 'page-timeout' | 'read-budget'

export type RosterRefreshOutcome =
  | { status: 'fresh' }
  | { status: 'backing-off'; error: string | null; attemptedAt: string | null }
  | { status: 'busy' }
  | { status: 'read'; users: number; pages: number; elapsedMs: number }
  | ({ status: 'paging' } & RosterReadProgress)
  | { status: 'superseded' }
  | { status: 'failed'; error: string; limit?: RosterReadLimit; progress?: RosterReadProgress }

const ROSTER_COLUMNS = sql.raw(
  'oid, mail, upn, display_name, guest, department, company_name, country, office_location, state, cost_center, manager_oid, manager_email, manager_name, assigned_sku_ids, job_title, division',
)

async function addPendingRows(tx: Pick<Db, 'execute'>, rows: readonly RosterRow[]): Promise<number> {
  let added = 0
  for (let i = 0; i < rows.length; i += ROSTER_WRITE_BATCH) {
    const res = await tx.execute<{ oid: string }>(sql`
      INSERT INTO directory_roster_pending (${ROSTER_COLUMNS})
      SELECT r.oid, r.mail, r.upn, r.display_name, r.guest, r.department, r.company_name, r.country,
             r.office_location, r.state, r.cost_center, r.manager_oid, r.manager_email, r.manager_name,
             r.assigned_sku_ids, r.job_title, r.division
        FROM jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + ROSTER_WRITE_BATCH))}::jsonb) AS r(
             oid text, mail text, upn text, display_name text, guest boolean, department text,
             company_name text, country text, office_location text, state text, cost_center text,
             manager_oid text, manager_email text, manager_name text, assigned_sku_ids text[], job_title text, division text)
      ON CONFLICT (oid) DO NOTHING
      RETURNING oid`)
    added += [...res].length
  }
  return added
}

async function claimRead(db: Pick<Db, 'execute'>, holdMs: number): Promise<string | null> {
  const rows = await db.execute<{ token: string }>(sql`
    INSERT INTO directory_roster_read (singleton, reading_until, reading_by)
    VALUES (true, clock_timestamp() + make_interval(secs => ${holdMs / 1000}), gen_random_uuid())
    ON CONFLICT (singleton) DO UPDATE SET reading_until = EXCLUDED.reading_until, reading_by = EXCLUDED.reading_by
      WHERE directory_roster_read.reading_until IS NULL OR directory_roster_read.reading_until < clock_timestamp()
    RETURNING reading_by::text AS token`)
  return [...rows][0]?.token ?? null
}

class RosterClaimLost extends Error {
  constructor() {
    super('Another run took over the directory read.')
    this.name = 'RosterClaimLost'
  }
}

async function assertClaim(tx: Pick<Db, 'execute'>, token: string): Promise<void> {
  const rows = await tx.execute(sql`
    SELECT 1 FROM directory_roster_read
     WHERE reading_by = ${token}::uuid AND reading_until > clock_timestamp()
       FOR UPDATE`)
  if ([...rows].length !== 1) throw new RosterClaimLost()
}

async function dropPending(tx: Pick<Db, 'execute'>): Promise<void> {
  await tx.execute(sql`DELETE FROM directory_roster_pending`)
  await tx.execute(sql`
    UPDATE directory_roster_read SET pending_next_link = NULL, pending_started_at = NULL,
           pending_pages = 0, pending_users = 0, pending_ms = 0`)
}

export async function refreshDirectoryRosterIfStale(
  db: Db,
  opts: {
    list?: (call: GraphCallOptions, read: DirectoryRosterReadOptions) => Promise<DirectoryRosterRead>
    call?: GraphCallOptions
    now?: () => number
    refreshAfterHours?: number
    retryAfterMinutes?: number
    minShareOfPrevious?: number
    readBudgetMs?: number
    pendingMaxHours?: number
  } = {},
): Promise<RosterRefreshOutcome> {
  const now = opts.now ?? Date.now
  const startedAt = now()
  const budgetMs = opts.readBudgetMs ?? ROSTER_READ_BUDGET_MS
  let claim: string | null = null
  let pending: PendingRead | null = null
  const progress = { pages: 0, users: 0 }
  let readStarted: number | null = null
  let pageSize = ROSTER_PAGE_SIZE_MAX
  try {
    const maxAgeMs = (opts.refreshAfterHours ?? ROSTER_REFRESH_AFTER_HOURS) * 3_600_000
    const retryAfterMs = (opts.retryAfterMinutes ?? ROSTER_RETRY_AFTER_MINUTES) * 60_000
    const notDue = (state: RosterState): RosterRefreshOutcome | null => {
      if (state.readAt && startedAt - state.readAt.getTime() <= maxAgeMs) return { status: 'fresh' }
      if (state.attemptError && state.attemptedAt && startedAt - state.attemptedAt.getTime() < retryAfterMs) {
        return { status: 'backing-off', error: shownAttemptReason(state.attemptError), attemptedAt: state.attemptedAt.toISOString() }
      }
      return null
    }
    const early = notDue(await loadRosterState(db))
    if (early) return early
    claim = await claimRead(db, budgetMs + ROSTER_CLAIM_SLACK_MS)
    if (!claim) return { status: 'busy' }
    const token = claim
    const before = await loadRosterState(db)
    const late = notDue(before)
    if (late) return late
    pageSize = before.pageSize
    const pendingMaxMs = (opts.pendingMaxHours ?? ROSTER_PENDING_MAX_HOURS) * 3_600_000
    pending = before.pending && startedAt - before.pending.startedAt.getTime() <= pendingMaxMs ? before.pending : null

    readStarted = Date.now()
    const readDeadline = Math.min(opts.call?.deadline ?? Number.POSITIVE_INFINITY, readStarted + budgetMs)
    const read = await (opts.list ?? listDirectoryRoster)(
      { ...opts.call, deadline: readDeadline },
      { resumeFrom: pending?.nextLink, pageSize, progress },
    )
    const totals = {
      pages: (pending?.pages ?? 0) + read.pages,
      elapsedMs: (pending?.ms ?? 0) + (Date.now() - readStarted),
    }
    const rows = read.entries.map(toRow)
    const duplicated = () => new RosterReadRefused('The directory read returned the same person more than once.')
    if (new Set(rows.map((r) => r.oid)).size !== rows.length) throw duplicated()

    if (read.nextLink) {
      if (totals.pages >= ROSTER_MAX_PAGES) throw new Error(`The directory read did not end after ${ROSTER_MAX_PAGES} pages.`)
      const nextLink = read.nextLink
      const users = await db.transaction(async (tx) => {
        await assertClaim(tx, token)
        if (!pending) await dropPending(tx)
        if ((await addPendingRows(tx, rows)) !== rows.length) throw duplicated()
        const users = (pending?.users ?? 0) + rows.length
        await tx.execute(sql`
          UPDATE directory_roster_read SET
            pending_next_link = ${nextLink},
            pending_started_at = COALESCE(${pending?.startedAt.toISOString() ?? null}::timestamptz, clock_timestamp()),
            pending_pages = ${totals.pages}, pending_users = ${users}, pending_ms = ${totals.elapsedMs}`)
        return users
      })
      return { status: 'paging', pages: totals.pages, users, elapsedMs: totals.elapsedMs }
    }

    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROSTER_LOCK}))`)
      await assertClaim(tx, token)
      const current = await loadRosterState(tx)
      if (current.readAt && current.readAt.getTime() > (before.readAt?.getTime() ?? 0)) {
        return { status: 'superseded' as const }
      }
      if (!pending) await dropPending(tx)
      if ((await addPendingRows(tx, rows)) !== rows.length) throw duplicated()
      const [counted] = [...(await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM directory_roster_pending`))]
      const users = Number(counted?.n ?? 0)
      if (users === 0) throw new RosterReadRefused('The directory read returned no users.')
      const previousUsable =
        before.readAt != null && startedAt - before.readAt.getTime() <= ROSTER_USABLE_HOURS * 3_600_000
      const minShare = opts.minShareOfPrevious ?? ROSTER_MIN_SHARE_OF_PREVIOUS
      if (previousUsable && users < before.users * minShare) {
        throw new RosterReadRefused(
          `The directory read returned ${users} users; the roster holds ${before.users}. Not replaced.`,
        )
      }
      await tx.execute(sql`DELETE FROM directory_roster`)
      await tx.execute(sql`
        INSERT INTO directory_roster (${ROSTER_COLUMNS}) SELECT ${ROSTER_COLUMNS} FROM directory_roster_pending`)
      // why(invariant): the reporting lines are derived from the roster just written, in the same transaction, so no reader sees a roster and a chain that disagree.
      await tx.execute(sql`SELECT rebuild_reporting_lines()`)
      await restoreRemovedFromRoster(tx)
      await dropPending(tx)
      await tx.execute(sql`
        UPDATE directory_roster_read SET read_at = clock_timestamp(), users = ${users}, pages = ${totals.pages},
               attempted_at = clock_timestamp(), attempt_error = NULL`)
      return { status: 'read' as const, users, pages: totals.pages, elapsedMs: totals.elapsedMs }
    })
  } catch (err) {
    if (err instanceof RosterClaimLost) return { status: 'busy' }
    // why(security): The full description goes to the server log only: a database error can carry roster rows (names, emails).
    console.warn(`[directory-roster] the roster read failed: ${describeError(err)}`)
    const cancelled = opts.call?.signal?.aborted === true
    const limit: RosterReadLimit | undefined =
      readStarted != null && !cancelled && isDirectoryTimeUp(err)
        ? wasCutByDeadline(err)
          ? 'read-budget'
          : 'page-timeout'
        : undefined
    const sofar: RosterReadProgress | undefined =
      readStarted != null
        ? {
            pages: (pending?.pages ?? 0) + progress.pages,
            users: (pending?.users ?? 0) + progress.users,
            elapsedMs: (pending?.ms ?? 0) + (Date.now() - readStarted),
          }
        : undefined
    const keepPending = pending != null && limit == null && isTransientGraphFailure(err)
    const nextPageSize = limit === 'page-timeout' ? Math.max(ROSTER_PAGE_SIZE_MIN, Math.floor(pageSize / 2)) : pageSize
    const error = withProgress(rosterFailureReason(err, limit, nextPageSize, budgetMs), sofar)
    try {
      const held = claim
      await db.transaction(async (tx) => {
        if (held) {
          await assertClaim(tx, held)
          await tx.execute(sql`
            UPDATE directory_roster_read SET attempted_at = clock_timestamp(), attempt_error = ${error},
                   page_size = ${nextPageSize}`)
          if (!keepPending) await dropPending(tx)
        } else {
          await tx.execute(sql`
            INSERT INTO directory_roster_read (singleton, attempted_at, attempt_error)
            VALUES (true, clock_timestamp(), ${error})
            ON CONFLICT (singleton) DO UPDATE SET
              attempted_at = EXCLUDED.attempted_at, attempt_error = EXCLUDED.attempt_error`)
        }
      })
    } catch {
      // The outcome below still says it.
    }
    return { status: 'failed', error, ...(limit ? { limit } : {}), ...(sofar ? { progress: sofar } : {}) }
  } finally {
    if (claim) {
      await db
        .execute(sql`
          UPDATE directory_roster_read SET reading_until = NULL, reading_by = NULL WHERE reading_by = ${claim}::uuid`)
        .catch(() => {})
    }
  }
}

function rosterFailureReason(err: unknown, limit: RosterReadLimit | undefined, nextPageSize: number, budgetMs: number): string {
  if (limit === 'page-timeout') {
    return `The directory read stopped: a page took over ${ROSTER_PAGE_TIMEOUT_MS / 1000} s (page-timeout). The next attempt asks for ${nextPageSize} people a page.`
  }
  if (limit === 'read-budget') {
    return `The directory read stopped: no page arrived within the ${Math.round(budgetMs / 1000)} s a run may spend reading (read-budget).`
  }
  return safeRosterError(err)
}

const PROGRESS_TAIL = / Read so far: \d{1,7} pages, \d{1,9} users, \d{1,9} s\.$/

function withProgress(reason: string, sofar: RosterReadProgress | undefined): string {
  if (!sofar) return reason
  return `${reason} Read so far: ${sofar.pages} pages, ${sofar.users} users, ${Math.round(sofar.elapsedMs / 1000)} s.`
}

export class RosterReadRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RosterReadRefused'
  }
}

export function safeRosterError(err: unknown): string {
  if (err instanceof GraphHttpError || err instanceof RosterReadRefused) return err.message
  const name = err instanceof Error ? err.name : typeof err
  const code = systemCode(err)
  return `${name}${code ? ` [${code}]` : ''} (the server log has the details)`
}

function systemCode(err: unknown): string | null {
  let cur: unknown = err
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object'; depth++) {
    const c = (cur as { code?: unknown }).code
    if (typeof c === 'string' && /^[A-Z0-9_]{1,40}$/.test(c)) return c
    cur = (cur as { cause?: unknown }).cause
  }
  return null
}

const SAFE_REASON_FORMS = [
  /^Graph request failed \(\d{3}\) for \/[A-Za-z0-9/_-]*(?:: [A-Za-z0-9_]{1,80})?\.$/,
  /^The directory read returned [^@]{0,200}$/,
  /^The directory read stopped: a page took over \d{1,4} s \(page-timeout\)\. The next attempt asks for \d{3} people a page\.$/,
  /^The directory read stopped: no page arrived within the \d{1,5} s a run may spend reading \(read-budget\)\.$/,
  /^[A-Za-z]{1,60}(?: \[[A-Z0-9_]{1,40}\])? \(the server log has the details\)$/,
]

export function shownAttemptReason(stored: string | null): string | null {
  if (!stored) return null
  const reason = stored.replace(PROGRESS_TAIL, '')
  return SAFE_REASON_FORMS.some((re) => re.test(reason)) ? stored : 'An earlier attempt failed (the server log has the details).'
}

const RUN_ERROR_MAX = 300

export function rosterRefreshError(outcome: RosterRefreshOutcome | null | undefined): string | null {
  if (!outcome || (outcome.status !== 'failed' && outcome.status !== 'backing-off')) return null
  const error = outcome.error
  if (!error) return null
  return error.length > RUN_ERROR_MAX ? `${error.slice(0, RUN_ERROR_MAX - 1)}…` : error
}

export function rosterReadProgress(outcome: RosterRefreshOutcome | null | undefined): string | null {
  if (!outcome) return null
  const s = (ms: number) => Math.round(ms / 1000)
  switch (outcome.status) {
    case 'paging':
      return `Read in progress: ${outcome.pages} pages, ${outcome.users} users, ${s(outcome.elapsedMs)} s so far. The next run continues it.`
    case 'read':
      return `Read to the end: ${outcome.pages} pages, ${outcome.users} users, ${s(outcome.elapsedMs)} s.`
    case 'busy':
      return 'Another run is reading the directory.'
    default:
      return null
  }
}

export type DirectorySource = 'roster' | 'per-person'

export interface RunDirectory {
  source: DirectorySource
  roster: DirectoryRoster | null
  refresh: RosterRefreshOutcome | null
}

export async function rosterForRun(
  db: Db,
  opts: {
    refresh?: boolean
    call?: GraphCallOptions
    list?: (call: GraphCallOptions, read: DirectoryRosterReadOptions) => Promise<DirectoryRosterRead>
    now?: () => number
  } = {},
): Promise<RunDirectory> {
  const refresh = opts.refresh
    ? await refreshDirectoryRosterIfStale(db, { call: opts.call, list: opts.list, now: opts.now })
    : null
  const roster = await loadDirectoryRoster(db, { now: opts.now }).catch(() => null)
  return { source: roster ? 'roster' : 'per-person', roster, refresh }
}
