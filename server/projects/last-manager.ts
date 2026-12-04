// why(rbac): lock the project row, then count open-ended PMs after the write; a non-admin who removes or demotes the last PM is refused.
import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Tx = PostgresJsDatabase<typeof schema>

export async function lockProjectRow(tx: Tx, projectId: string): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM project WHERE id = ${projectId}::uuid FOR UPDATE`)
}

export async function lockProjectRowAt(tx: Tx, projectId: string, requestAt: string): Promise<string> {
  await lockProjectRow(tx, projectId)
  const [row] = await tx.execute<{ at: string }>(sql`
    SELECT to_char(GREATEST(${requestAt}::timestamptz, clock_timestamp()) AT TIME ZONE 'UTC',
                   'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
  `)
  return row!.at
}

export async function countOpenEndedManagers(tx: Tx, projectId: string, at: string): Promise<number> {
  const [row] = await tx.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n
    FROM project_assignment
    WHERE project_id = ${projectId}::uuid
      AND role = 'manager'
      AND effective @> ${at}::timestamptz
      AND upper_inf(effective)
  `)
  return row?.n ?? 0
}

export function lastManagerConflict() {
  return createError({
    statusCode: 409,
    statusMessage: 'This is the project’s last manager',
    data: {
      type: 'https://tokenscope.example.com/errors/last-project-manager',
      title: 'A project needs a manager',
      status: 409,
      detail:
        'This change would leave the project without a manager. Make someone else a manager first, or ask an admin.',
    },
  })
}
