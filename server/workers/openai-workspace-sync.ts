import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  createOpenAiWorkspaceClient,
  OpenAiWorkspaceApiError,
} from '../reconciliation/openai/client'
import { readOpenaiAdminKey } from '../reconciliation/credentials'
import {
  persistOpenAiWorkspaceSlice,
  type WorkspaceConfig,
  type WorkspaceTransaction,
} from '../reconciliation/openai/workspace-slice'
import { markDaysOnCredits, openAiDaysUnderPlan, writeOpenAiBillDays } from '../reconciliation/openai/bill'

type Db = PostgresJsDatabase<typeof schema>
const dayMs = 86_400_000
const defaultWindowDays = 4
const maxWindowDays = 7

type PullFailure =
  | 'configuration'
  | 'plan-mismatch'
  | 'provider-unavailable'
  | 'provider-denied'
  | 'rate-limited'
  | 'storage-unavailable'
type BillWeekFailure = { connectionId: string; from: string; category: PullFailure; httpStatus?: number }
type WorkspaceFailure = { connectionId: string; category: PullFailure; httpStatus?: number }
interface ProviderOptions {
  now?: Date
  startingAt?: string
  endingAt?: string
  externalOrgId?: string
  baseUrl?: string
  pageSize?: number
  afterPersist?: (
    tx: WorkspaceTransaction,
    connectionId: string,
    days: string[],
  ) => Promise<unknown>
}

function closedDays(now: Date, startingAt?: string, endingAt?: string) {
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00Z')
  const end = endingAt ? new Date(endingAt + 'T00:00:00Z') : today
  const start = startingAt
    ? new Date(startingAt + 'T00:00:00Z')
    : new Date(end.getTime() - defaultWindowDays * dayMs)
  const count = (end.getTime() - start.getTime()) / dayMs
  if (!Number.isSafeInteger(count) || count < 1 || count > maxWindowDays || end > today) {
    throw new Error('OpenAI usage pull requires a window of one to seven closed UTC days.')
  }
  return {
    start,
    end,
    days: Array.from({ length: count }, (_, i) =>
      new Date(start.getTime() + i * dayMs).toISOString().slice(0, 10),
    ),
  }
}

async function pull(
  client: ReturnType<typeof createOpenAiWorkspaceClient>,
  start: Date,
  end: Date,
) {
  const [roster, userRows, workspaceRows] = await Promise.all([
    client.readMembers(),
    client.readUsage(start, end),
    client.readUsage(start, end, { group: 'workspace' }),
  ])
  return { roster, userRows, workspaceRows }
}

function contradictsPlan(
  slice: Pick<Awaited<ReturnType<typeof pull>>, 'userRows' | 'workspaceRows'>,
  plan: WorkspaceConfig['billingPlan'],
) {
  const clients = [...slice.userRows, ...slice.workspaceRows]
    .flatMap((row) => row.clients)
    .filter((client) => client.client_id.startsWith('CODEX_'))
  const selected = plan === 'enterprise-usd' ? 'cost_usd' : 'credits'
  const other = selected === 'cost_usd' ? 'credits' : 'cost_usd'
  return (
    clients.every((client) => client[selected] == null) &&
    clients.some((client) => (client[other] ?? 0) > 0)
  )
}

const amounts = (read: Pick<Awaited<ReturnType<typeof pull>>, 'userRows' | 'workspaceRows'>) =>
  [...read.userRows, ...read.workspaceRows].flatMap((row) => [row.totals, ...row.clients]).map((m) => m.cost_usd)

function describePullFailures(failures: Pick<WorkspaceFailure, 'category' | 'httpStatus'>[]): string {
  return [
    ...new Set(
      failures.map(({ category, httpStatus }) =>
        httpStatus === undefined ? category : `${category} (HTTP ${httpStatus})`,
      ),
    ),
  ]
    .sort()
    .join(', ')
}

function providerFailure(error: unknown): { category: PullFailure; httpStatus?: number } {
  const httpStatus = error instanceof OpenAiWorkspaceApiError ? error.status : undefined
  const category =
    httpStatus === 429
      ? 'rate-limited'
      : httpStatus === 401 || httpStatus === 403
        ? 'provider-denied'
        : 'provider-unavailable'
  return { category, httpStatus }
}

// why(invariant): the current and previous UTC month, in the week-long windows the API allows, ending before today.
function billWeeks(now: Date) {
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00Z')
  const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1))
  const weeks: ReturnType<typeof closedDays>[] = []
  for (let start = first.getTime(); start < today.getTime(); start += maxWindowDays * dayMs) {
    const end = Math.min(start + maxWindowDays * dayMs, today.getTime())
    weeks.push(closedDays(now, new Date(start).toISOString().slice(0, 10), new Date(end).toISOString().slice(0, 10)))
  }
  return weeks
}

// why(invariant): once a day, late corrections reach the bill. It writes bill rows only, never usage rows people have tagged; a week that fails keeps its rows and is tried again on the next run.
async function rereadOpenAiBill(
  db: Db,
  connection: WorkspaceConfig,
  client: ReturnType<typeof createOpenAiWorkspaceClient>,
  now: Date,
): Promise<BillWeekFailure[]> {
  const failures: BillWeekFailure[] = []
  const weeks = billWeeks(now)
  const underPlan = await openAiDaysUnderPlan(db, connection.id, connection.billingPlan, weeks.flatMap((w) => w.days))
  let settingsChanged = false
  const underSameSettings = (write: (tx: WorkspaceTransaction) => Promise<unknown>) =>
    db.transaction(async (tx) => {
      const [current] = await tx.execute<{ id: string }>(sql`
        SELECT id FROM provider_enterprise
         WHERE id = ${connection.id}::uuid AND reconciliation_mode = 'reconciled'
           AND openai_billing_plan = ${connection.billingPlan}
           AND external_id = ${connection.externalId}
           AND credential_secret_name IS NOT DISTINCT FROM ${connection.credentialSecretName}
         FOR UPDATE`)
      if (current) await write(tx)
      else settingsChanged = true
    })
  // why(provider): weeks priced only in credits, until a later week tells which they are: the time before the workspace moved to the dollar plan, or a plan set wrong here.
  let inCredits: string[][] = []
  for (const { start, end, days } of weeks) {
    const from = days[0]!
    let userRows, workspaceRows
    try {
      ;[userRows, workspaceRows] = await Promise.all([
        client.readUsage(start, end),
        client.readUsage(start, end, { group: 'workspace' }),
      ])
    } catch (error) {
      failures.push({ connectionId: connection.id, from, ...providerFailure(error) })
      continue
    }
    const read = underPlan({ userRows, workspaceRows })
    if (contradictsPlan(read, connection.billingPlan)) {
      if (amounts(read).every((usd) => usd == null)) inCredits.push(days)
      else failures.push({ connectionId: connection.id, from, category: 'plan-mismatch' })
      continue
    }
    const before = amounts(read).some((usd) => (usd ?? 0) > 0) ? inCredits.flat() : []
    try {
      await underSameSettings(async (tx) => {
        await writeOpenAiBillDays(tx, {
          connectionId: connection.id,
          billingPlan: connection.billingPlan,
          pulledAt: now,
          days,
          ...read,
        })
        // why(invariant): after the write, which would otherwise take the quiet days of this first dollar week for days on credits and leave them unread.
        await markDaysOnCredits(tx, connection.id, before)
      })
      if (before.length > 0) inCredits = []
    } catch {
      failures.push({ connectionId: connection.id, from, category: 'storage-unavailable' })
    }
  }
  for (const days of inCredits) failures.push({ connectionId: connection.id, from: days[0]!, category: 'plan-mismatch' })
  // why(invariant): the stamp says both months were read under these settings, which is what settles their days; settings changed during the read leave it to the next run.
  if (failures.length === 0 && !settingsChanged) {
    await db.execute(sql`
      UPDATE provider_enterprise SET openai_bill_reread_at = ${now.toISOString()}::timestamptz
       WHERE id = ${connection.id}::uuid`)
  }
  return failures
}

export async function runOpenAiWorkspaceSync(db: Db, opts: ProviderOptions = {}) {
  const now = opts.now ?? new Date()
  const { start, end, days } = closedDays(now, opts.startingAt, opts.endingAt)
  // why(invariant): an explicit window is a repair of those days, so only the scheduled window reads the two months again.
  const rereads = !opts.startingAt && !opts.endingAt
  const today = now.toISOString().slice(0, 10)
  const connections = await db.execute<WorkspaceConfig & { rereadDue: boolean; dollarDays: string[] | null }>(sql`
    SELECT id::text AS id, external_id AS "externalId", credential_secret_name AS "credentialSecretName",
           openai_billing_plan AS "billingPlan",
           (openai_billing_plan = 'enterprise-usd'
             AND (openai_bill_reread_at IS NULL OR (openai_bill_reread_at AT TIME ZONE 'UTC')::date < ${today}::date)) AS "rereadDue",
           (SELECT array_agg(d) FROM unnest(${sql.param(days)}::text[]) AS d WHERE d::date <@ openai_bill_due) AS "dollarDays"
      FROM provider_enterprise
     WHERE provider = 'openai' AND reconciliation_mode = 'reconciled'
       AND openai_billing_plan IN ('enterprise-usd', 'enterprise-credits')
       ${opts.externalOrgId ? sql`AND external_id = ${opts.externalOrgId}` : sql``}
     ORDER BY external_id
  `)

  const failures: WorkspaceFailure[] = []
  let daysWritten = 0
  let rowsWritten = 0
  let daysKeptPreviousPlan = 0
  let daysMissingClientBreakdown = 0
  let identityConflicts = 0
  const billWeekFailures: BillWeekFailure[] = []
  for (const connection of connections) {
    const adminKey = readOpenaiAdminKey(connection.credentialSecretName)
    if (!adminKey) {
      failures.push({ connectionId: connection.id, category: 'configuration' })
      continue
    }
    const client = createOpenAiWorkspaceClient({
      workspaceId: connection.externalId,
      adminKey,
      baseUrl: opts.baseUrl,
      pageSize: opts.pageSize,
    })
    let slice: Awaited<ReturnType<typeof pull>>
    try {
      slice = await pull(client, start, end)
    } catch (error) {
      failures.push({ connectionId: connection.id, ...providerFailure(error) })
      continue
    }
    // why(provider): after a switch to credits the first reads still hold the last dollar days, which say nothing about the new plan.
    const dollarDays = new Set(connection.billingPlan === 'enterprise-credits' ? (connection.dollarDays ?? []) : [])
    const ofPlan = (row: { start_time: number }) => !dollarDays.has(new Date(row.start_time * 1000).toISOString().slice(0, 10))
    if (contradictsPlan({ userRows: slice.userRows.filter(ofPlan), workspaceRows: slice.workspaceRows.filter(ofPlan) }, connection.billingPlan)) {
      failures.push({ connectionId: connection.id, category: 'plan-mismatch' })
      continue
    }
    try {
      const written = await persistOpenAiWorkspaceSlice(
        db,
        { ...slice, connection, days, pulledAt: now },
        opts.afterPersist,
      )
      daysWritten += written.daysWritten
      rowsWritten += written.rowsWritten
      daysKeptPreviousPlan += written.daysKeptPreviousPlan
      daysMissingClientBreakdown += written.daysMissingClientBreakdown
      identityConflicts += written.identityConflicts
    } catch {
      failures.push({ connectionId: connection.id, category: 'storage-unavailable' })
    }
    if (rereads && connection.rereadDue) {
      billWeekFailures.push(...(await rereadOpenAiBill(db, connection, client, now)))
    }
  }
  const partialFailure = failures.length > 0 && failures.length < connections.length
  return {
    workspaces: connections.length,
    daysWritten,
    rowsWritten,
    daysKeptPreviousPlan,
    daysMissingClientBreakdown,
    identityConflicts,
    failures,
    ...(billWeekFailures.length > 0 ? { billWeekFailures } : {}),
    // why(invariant): the worker alert and the run list count these; the reason stands in the conditions below, so it is not given a second time.
    partsFailed: failures.length + billWeekFailures.length,
    ...(partialFailure || daysMissingClientBreakdown > 0 || billWeekFailures.length > 0
      ? {
          conditions: {
            ...(partialFailure
              ? {
                  openaiPartialPull: {
                    severity: 'warning',
                    count: failures.length,
                    reason: describePullFailures(failures),
                  },
                }
              : {}),
            ...(billWeekFailures.length > 0
              ? {
                  openaiBillReread: {
                    severity: 'warning',
                    count: billWeekFailures.length,
                    reason: `Weeks of the OpenAI bill kept their old amounts: ${describePullFailures(billWeekFailures)}.`,
                  },
                }
              : {}),
            ...(daysMissingClientBreakdown > 0
              ? {
                  openaiMissingClientBreakdown: {
                    severity: 'warning',
                    count: daysMissingClientBreakdown,
                    reason: 'OpenAI returned usage totals without client breakdowns.',
                  },
                }
              : {}),
          },
        }
      : {}),
  }
}

export function failIfNoOpenAiWorkspaceRead(
  result: Awaited<ReturnType<typeof runOpenAiWorkspaceSync>>,
) {
  if (result.workspaces === 0 || result.failures.length < result.workspaces) return result
  const reasons = describePullFailures(result.failures)
  throw new Error(
    `No OpenAI workspace usage could be read: ${result.failures.length} failure(s): ${reasons}.`,
  )
}
