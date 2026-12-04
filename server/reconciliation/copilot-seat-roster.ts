import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

export interface RosterSeat {
  login: string
  licenseOrg: string | null
  teammateId: string | null
  lastActivityAt: string | null
  createdAt: string | null
}

function laterOf(a: string | null, b: string | null): string | null {
  if (a === null) return b
  if (b === null) return a
  return Date.parse(a) >= Date.parse(b) ? a : b
}

function earlierOf(a: string | null, b: string | null): string | null {
  if (a === null) return b
  if (b === null) return a
  return Date.parse(a) <= Date.parse(b) ? a : b
}

export function dedupeRosterSeats(seats: RosterSeat[]): RosterSeat[] {
  const byLogin = new Map<string, RosterSeat>()
  for (const s of seats) {
    const key = s.login.toLowerCase()
    const prev = byLogin.get(key)
    if (!prev) {
      byLogin.set(key, { ...s })
      continue
    }
    prev.lastActivityAt = laterOf(prev.lastActivityAt, s.lastActivityAt)
    prev.createdAt = earlierOf(prev.createdAt, s.createdAt)
    prev.teammateId = prev.teammateId ?? s.teammateId
    prev.licenseOrg = prev.licenseOrg ?? s.licenseOrg
  }
  return [...byLogin.values()]
}

// why(invariant): the caller passes only a complete roster; seats missing from it are deleted, so a partial pull would drop real seats.
export async function replaceCopilotSeatRoster(
  db: Db,
  args: { enterpriseSlug: string; seats: RosterSeat[]; seenAt: Date },
): Promise<{ upserted: number; removed: number } | null> {
  const [ent] = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM provider_enterprise
     WHERE provider = 'github' AND lower(external_id) = lower(${args.enterpriseSlug})
  `)
  if (!ent) return null
  const seats = dedupeRosterSeats(args.seats)
  const payload = JSON.stringify(
    seats.map((s) => ({
      login: s.login,
      license_org: s.licenseOrg,
      teammate_id: s.teammateId,
      last_activity_at: s.lastActivityAt,
      created_at: s.createdAt,
    })),
  )
  const seenAt = args.seenAt.toISOString()
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO copilot_seat_roster
        (provider_enterprise_id, github_login, license_org, teammate_id, last_activity_at, created_at, seen_at)
      SELECT ${ent.id}::uuid, r.login, r.license_org, r.teammate_id, r.last_activity_at, r.created_at, ${seenAt}::timestamptz
        FROM jsonb_to_recordset(${payload}::jsonb)
          AS r(login text, license_org text, teammate_id uuid, last_activity_at timestamptz, created_at timestamptz)
      ON CONFLICT (provider_enterprise_id, (lower(github_login))) DO UPDATE SET
        github_login = EXCLUDED.github_login,
        license_org = EXCLUDED.license_org,
        teammate_id = EXCLUDED.teammate_id,
        last_activity_at = EXCLUDED.last_activity_at,
        created_at = EXCLUDED.created_at,
        seen_at = EXCLUDED.seen_at
    `)
    const removed = await tx.execute<{ id: string }>(sql`
      DELETE FROM copilot_seat_roster
       WHERE provider_enterprise_id = ${ent.id}::uuid
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_to_recordset(${payload}::jsonb) AS r(login text)
            WHERE lower(r.login) = lower(copilot_seat_roster.github_login)
         )
      RETURNING id::text AS id
    `)
    return { upserted: seats.length, removed: removed.length }
  })
}
