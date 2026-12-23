import { and, eq, inArray, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  openaiWorkspaceDailyUsage,
  openaiWorkspaceUsageDay,
  openaiWorkspaceUser,
  type providerEnterprise,
} from '../../../drizzle/schema'
import type * as schema from '../../../drizzle/schema'
import { canonicaliseEmail } from '../../../shared/identity/email'
import type { createOpenAiWorkspaceClient } from './client'
import { listConflictedOpenaiUsers, preserveOpenaiIdentityHolds } from './identity-holds'
import { writeOpenAiBillDays } from './bill'

type Db = PostgresJsDatabase<typeof schema>
export type WorkspaceTransaction = Parameters<Parameters<Db['transaction']>[0]>[0]
type OpenAiClient = ReturnType<typeof createOpenAiWorkspaceClient>
type UsageRow = Awaited<ReturnType<OpenAiClient['readUsage']>>[number]
type Member = Awaited<ReturnType<OpenAiClient['readMembers']>>[number]

export type WorkspaceBillingPlan = 'enterprise-usd' | 'enterprise-credits'
export type WorkspaceConfig = Pick<
  typeof providerEnterprise.$inferSelect,
  'id' | 'externalId' | 'credentialSecretName'
> & {
  billingPlan: WorkspaceBillingPlan
}

interface WorkspaceSlice {
  days: string[]
  connection: WorkspaceConfig
  pulledAt: Date
  roster: Member[]
  userRows: UsageRow[]
  workspaceRows: UsageRow[]
}

const numericValue = (value: number | string | null | undefined) =>
  value == null ? null : String(value)
const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10)
const daySeconds = 86_400

function missingClientBreakdown(row: UsageRow): boolean {
  return (
    row.clients.length === 0 &&
    Object.values(row.totals).some((value) => typeof value === 'number' && value > 0)
  )
}

function usageRows(slice: WorkspaceSlice) {
  const days = new Set(slice.days)
  const seen = new Set<string>()
  function rows(rawRows: UsageRow[], aggregate: boolean) {
    return rawRows.flatMap((row) => {
      const usageDay = day(row.start_time)
      const providerUserId = aggregate ? '' : row.user_id
      if (
        !days.has(usageDay) ||
        row.start_time % daySeconds !== 0 ||
        row.end_time !== row.start_time + daySeconds ||
        (aggregate ? row.user_id != null : !providerUserId)
      ) {
        throw new Error('The OpenAI usage response has an unexpected day or group.')
      }
      const key = JSON.stringify([usageDay, providerUserId])
      if (seen.has(key)) throw new Error('The OpenAI usage response repeats a day and user group.')
      seen.add(key)
      const clients = new Set<string>()
      return (row.clients ?? []).map((client) => {
        if (!client.client_id || clients.has(client.client_id)) {
          throw new Error('The OpenAI usage response repeats a client breakdown.')
        }
        clients.add(client.client_id)
        return {
          connectionId: slice.connection.id,
          usageDay,
          providerUserId: providerUserId ?? '',
          clientId: client.client_id,
          credits: numericValue(client.credits),
          costUsd: numericValue(client.cost_usd),
          estimatedCostUsd: numericValue(client.estimated_cost_usd),
          uncachedInputTokens: client.uncached_text_input_tokens ?? null,
          cachedInputTokens: client.cached_text_input_tokens ?? null,
          outputTokens: client.text_output_tokens ?? null,
          totalTokens: client.text_total_tokens ?? null,
          messages: client.messages ?? null,
          chats: client.chats ?? null,
        }
      })
    })
  }
  return [...rows(slice.userRows, false), ...rows(slice.workspaceRows, true)]
}

function rosterById(roster: Member[]): Map<string, string> {
  const byId = new Map<string, string>()
  for (const member of roster) {
    if (!member.id || byId.has(member.id)) throw new Error('The OpenAI roster repeats a user ID.')
    byId.set(member.id, canonicaliseEmail(member.email))
  }
  return byId
}

async function applyRoster(
  tx: WorkspaceTransaction,
  slice: WorkspaceSlice,
  roster: Map<string, string>,
) {
  const connectionId = slice.connection.id
  const emailAddresses = [...new Set(roster.values())].filter(Boolean)
  const matches = emailAddresses.length
    ? await tx.execute<{ address: string; id: string }>(sql`
    WITH requested AS (SELECT unnest(${sql.param(emailAddresses)}::text[]) AS address),
    candidates AS (
      SELECT r.address, t.id
        FROM requested r JOIN teammate t ON lower(t.email) = r.address
       WHERE t.is_active AND NOT t.provisional AND t.entra_oid NOT LIKE 'bill:%'
      UNION
      SELECT r.address, t.id
        FROM requested r
        JOIN teammate_identity_map i ON lower(i.identifier) = r.address
        JOIN teammate t ON t.id = i.teammate_id
       WHERE i.identifier_kind = 'email' AND i.verified_at IS NOT NULL
         AND t.is_active AND NOT t.provisional AND t.entra_oid NOT LIKE 'bill:%'
    )
    SELECT address, (array_agg(id))[1]::text AS id
      FROM candidates GROUP BY address HAVING count(*) = 1
  `)
    : []
  const matchByEmail = new Map(matches.map((row) => [row.address, row.id]))
  await tx
    .update(openaiWorkspaceUser)
    .set({ activeMember: false })
    .where(
      and(
        eq(openaiWorkspaceUser.connectionId, connectionId),
        eq(openaiWorkspaceUser.activeMember, true),
      ),
    )

  const observedUsers = new Map(
    [...roster].map(([providerUserId, email]) => [
      providerUserId,
      { providerUserId, teammateId: matchByEmail.get(email) ?? null, activeMember: true },
    ]),
  )
  for (const row of slice.userRows) {
    if (row.user_id && !observedUsers.has(row.user_id)) {
      observedUsers.set(row.user_id, {
        providerUserId: row.user_id,
        teammateId: null,
        activeMember: false,
      })
    }
  }

  const values = [...observedUsers.values()].map((row) => ({
    ...row,
    connectionId,
    lastSeenAt: slice.pulledAt,
  }))
  const matchedIds = values.filter((row) => row.teammateId !== null).map((row) => row.providerUserId)
  const retainedDays = matchedIds.length
    ? await tx.execute<{ day: string }>(sql`
        SELECT DISTINCT d.usage_day::text AS day
          FROM openai_workspace_daily_usage d
          JOIN openai_workspace_user u USING (connection_id, provider_user_id)
         WHERE d.connection_id = ${connectionId}::uuid
           AND d.provider_user_id = ANY(${sql.param(matchedIds)}::text[])
           AND u.teammate_id IS NULL AND NOT u.identity_conflict
           AND NOT d.identity_held AND left(d.client_id, 6) = 'CODEX_'
      `)
    : []
  for (let offset = 0; offset < values.length; offset += 500) {
    await tx
      .insert(openaiWorkspaceUser)
      .values(values.slice(offset, offset + 500))
      .onConflictDoUpdate({
        target: [openaiWorkspaceUser.connectionId, openaiWorkspaceUser.providerUserId],
        set: {
          teammateId: sql`CASE WHEN ${openaiWorkspaceUser.identityConflict}
            THEN ${openaiWorkspaceUser.teammateId}
            ELSE coalesce(${openaiWorkspaceUser.teammateId}, excluded.teammate_id)
          END`,
          identityConflict: sql`${openaiWorkspaceUser.identityConflict} OR (
            ${openaiWorkspaceUser.teammateId} IS NOT NULL
            AND excluded.teammate_id IS NOT NULL
            AND ${openaiWorkspaceUser.teammateId} <> excluded.teammate_id
          )`,
          activeMember: sql`excluded.active_member`,
          lastSeenAt: sql`excluded.last_seen_at`,
        },
      })
  }
  return retainedDays.map((row) => row.day)
}

export async function persistOpenAiWorkspaceSlice(
  db: Db,
  slice: WorkspaceSlice,
  afterPersist?: (
    tx: WorkspaceTransaction,
    connectionId: string,
    days: string[],
  ) => Promise<unknown>,
) {
  const observedDays = new Set(slice.workspaceRows.map((row) => day(row.start_time)))
  const missingClientDays = new Set(
    [...slice.userRows, ...slice.workspaceRows]
      .filter(missingClientBreakdown)
      .map((row) => day(row.start_time)),
  )
  const checkedRows = usageRows(slice)
  const roster = rosterById(slice.roster)
  const connectionId = slice.connection.id
  return db.transaction(async (tx) => {
    const [current] = await tx.execute<{ id: string }>(sql`
      SELECT id FROM provider_enterprise
       WHERE id = ${connectionId}::uuid AND provider = 'openai'
         AND reconciliation_mode = 'reconciled'
         AND openai_billing_plan = ${slice.connection.billingPlan}
         AND external_id = ${slice.connection.externalId}
         AND credential_secret_name IS NOT DISTINCT FROM ${slice.connection.credentialSecretName}
       FOR UPDATE
    `)
    const unchanged = {
      daysWritten: 0,
      rowsWritten: 0,
      daysKeptPreviousPlan: 0,
      daysMissingClientBreakdown: 0,
      identityConflicts: 0,
    }
    if (!current) return unchanged
    // why(invariant): the bill is written before anything can drop a day: a total with no client breakdown still belongs on it.
    await writeOpenAiBillDays(tx, {
      connectionId,
      billingPlan: slice.connection.billingPlan,
      pulledAt: slice.pulledAt,
      days: slice.days,
      userRows: slice.userRows,
      workspaceRows: slice.workspaceRows,
    })
    const [latest] = await tx.execute<{ stale: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM openai_workspace_usage_day
         WHERE connection_id = ${connectionId}::uuid AND pulled_at >= ${slice.pulledAt.toISOString()}::timestamptz
      ) AS stale
    `)
    if (latest?.stale) return unchanged

    const retainedDays = await applyRoster(tx, slice, roster)
    const conflicts = await listConflictedOpenaiUsers(tx, connectionId)
    const previousPlans = await tx
      .select({
        usageDay: openaiWorkspaceUsageDay.usageDay,
        billingPlan: openaiWorkspaceUsageDay.billingPlan,
      })
      .from(openaiWorkspaceUsageDay)
      .where(
        and(
          eq(openaiWorkspaceUsageDay.connectionId, connectionId),
          inArray(openaiWorkspaceUsageDay.usageDay, slice.days),
        ),
      )
    const protectedDays = new Set(
      previousPlans
        .filter((row) => row.billingPlan !== slice.connection.billingPlan)
        .map((row) => row.usageDay),
    )
    const completeDays = slice.days.filter(
      (usageDay) =>
        observedDays.has(usageDay) &&
        !protectedDays.has(usageDay) &&
        !missingClientDays.has(usageDay),
    )
    const coverage = {
      daysKeptPreviousPlan: protectedDays.size,
      daysMissingClientBreakdown: missingClientDays.size,
      identityConflicts: conflicts.size,
    }
    if (completeDays.length === 0) {
      if (retainedDays.length > 0) await afterPersist?.(tx, connectionId, retainedDays)
      return { ...unchanged, ...coverage }
    }
    const daysToReplace = new Set(completeDays)
    const daily = await preserveOpenaiIdentityHolds(
      tx,
      connectionId,
      completeDays,
      checkedRows.filter((row) => daysToReplace.has(row.usageDay)),
      conflicts,
    )
    await tx
      .delete(openaiWorkspaceUsageDay)
      .where(
        and(
          eq(openaiWorkspaceUsageDay.connectionId, connectionId),
          inArray(openaiWorkspaceUsageDay.usageDay, completeDays),
        ),
      )
    await tx.insert(openaiWorkspaceUsageDay).values(
      completeDays.map((usageDay) => ({
        connectionId,
        usageDay,
        billingPlan: slice.connection.billingPlan,
        pulledAt: slice.pulledAt,
      })),
    )
    for (let offset = 0; offset < daily.length; offset += 500) {
      await tx.insert(openaiWorkspaceDailyUsage).values(daily.slice(offset, offset + 500))
    }
    await afterPersist?.(tx, connectionId, [...new Set([...completeDays, ...retainedDays])])
    return {
      daysWritten: completeDays.length,
      rowsWritten: daily.length,
      ...coverage,
    }
  })
}
