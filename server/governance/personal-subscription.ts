import { sql } from 'drizzle-orm'
import { clearUnseen, startRun } from '../alerts'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

export function personalSubscriptionLockKey(args: { teammateId: string; tool: string }): string {
  return `${args.teammateId}:${args.tool}`
}

export async function hasActivePersonalSubscription(
  db: Db,
  args: { teammateId: string; tool: string },
): Promise<boolean> {
  const rows = await db.execute<{ exists: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1
      FROM personal_subscription_declaration
      WHERE teammate_id = ${args.teammateId}::uuid
        AND tool = ${args.tool}
        AND revoked_at IS NULL
    ) AS exists
  `)
  return rows[0]?.exists ?? false
}

export async function resolvePersonalSubscriptionPrompts(
  db: Db,
  args: { teammateId: string; tool: string },
): Promise<number> {
  return clearUnseen(db, 'personal-subscription-prompt', await startRun(db), {
    prefix: `teammate-tool-month:${args.teammateId}:${args.tool}:`,
  })
}
