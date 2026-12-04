import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { consola } from 'consola'
import { createError } from 'h3'
import { emailKey, normaliseEmailForKey } from './person-key'

type Db = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export interface ReturningPerson {
  email: string
  displayName?: string | null
  oid?: string | null
}

export type RemovedMatch = 'any-identity' | 'placeholder-only'

function keyOrNull(email: string): string | null {
  try {
    return emailKey(email)
  } catch (err) {
    consola.warn('[removed-person] the person-match key is unavailable, so a removed person is not matched:', err instanceof Error ? err.message : err)
    return null
  }
}

// why(invariant): a live row holding the email wins; restoring onto a second holder of the same email would break the email's uniqueness and merge two people.
const noLiveHolder = (email: SQL) => sql`NOT EXISTS (
  SELECT 1 FROM teammate o
   WHERE lower(o.email) = ${email} AND NOT o.provisional AND o.id <> t.id)`

// why(security): with a directory id in hand a key match may only land on that id or on a placeholder row, never on another real directory id, so a reused address gives a new row.
function identityScope(match: RemovedMatch, oid: string | null | undefined): SQL {
  if (match === 'placeholder-only') return sql`AND t.entra_oid LIKE 'bill:%'`
  if (oid) return sql`AND (t.entra_oid = ${oid} OR t.entra_oid LIKE 'bill:%')`
  return sql``
}

export async function findRemovedByEmail(
  tx: Db,
  person: ReturningPerson,
  match: RemovedMatch = 'any-identity',
): Promise<string | null> {
  const key = keyOrNull(person.email)
  if (key === null) return null
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT t.id::text AS id FROM teammate t
     WHERE t.email_key = ${key} AND t.personal_removed_at IS NOT NULL AND NOT t.provisional
       ${identityScope(match, person.oid)}
     LIMIT 1`)
  return [...rows][0]?.id ?? null
}

export async function restorePerson(tx: Db, id: string, person: ReturningPerson): Promise<boolean> {
  const email = normaliseEmailForKey(person.email)
  if (email === '') return false
  const rows = await tx.execute<{ id: string }>(sql`
    UPDATE teammate t
       SET email = ${email}, display_name = ${person.displayName ?? null},
           email_key = NULL, personal_removed_at = NULL, last_sync_at = now()
     WHERE t.id = ${id}::uuid AND t.personal_removed_at IS NOT NULL
       AND ${noLiveHolder(sql`${email}`)}
     RETURNING t.id::text AS id`)
  return [...rows].length > 0
}

export async function restoreRemovedByEmail(
  tx: Db,
  person: ReturningPerson,
  match: RemovedMatch = 'any-identity',
): Promise<string | null> {
  const id = await findRemovedByEmail(tx, person, match)
  if (id === null) return null
  return (await restorePerson(tx, id, person)) ? id : null
}

// why(security): a refused restore must not let the person sign in onto a row that still holds the placeholder email; the sign-in fails here, logged, and an admin resolves the duplicate.
export async function restoreOrRefuse(tx: Db, id: string, person: ReturningPerson): Promise<void> {
  if (await restorePerson(tx, id, person)) return
  const still = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM teammate WHERE id = ${id}::uuid AND personal_removed_at IS NOT NULL`)
  if ([...still].length === 0) return
  consola.error(`[removed-person] teammate ${id} returned but another person already holds their email, so it was not restored`)
  throw createError({
    statusCode: 409,
    statusMessage: 'Identity collision',
    data: {
      type: 'https://tokenscope.example.com/errors/identity-collision',
      title: 'Identity collision',
      status: 409,
      detail: 'Another account already holds this email address, so this record cannot be reactivated. Ask an admin to resolve the duplicate.',
    },
  })
}

export interface RemovedRow {
  id: string
  regionId: string
  orgUnitId: string
  role: string
}

// why(rbac): the row stays locked until the caller's transaction ends, so the region a caller checks is still the row's region when it is restored
export async function findRemovedByOid(tx: Db, oid: string): Promise<RemovedRow | null> {
  const rows = await tx.execute<{ id: string; region_id: string; org_unit_id: string; role: string }>(sql`
    SELECT t.id::text AS id, t.region_id::text AS region_id, t.org_unit_id::text AS org_unit_id, t.role
      FROM teammate t
     WHERE t.entra_oid = ${oid} AND t.personal_removed_at IS NOT NULL AND NOT t.provisional
     LIMIT 1
       FOR UPDATE OF t`)
  const r = [...rows][0]
  return r ? { id: r.id, regionId: r.region_id, orgUnitId: r.org_unit_id, role: r.role } : null
}

export async function restoreRemovedByOid(
  tx: Db,
  oid: string,
  person: ReturningPerson,
): Promise<string | null> {
  const id = (await findRemovedByOid(tx, oid))?.id
  if (!id) return null
  await restoreOrRefuse(tx, id, person)
  return id
}

export async function restoreRemovedPeople(
  tx: Db,
  people: readonly ReturningPerson[],
): Promise<Map<string, string>> {
  const byKey = new Map<string, { email: string; key: string; display_name: string | null; oid: string | null }>()
  for (const p of people) {
    const email = normaliseEmailForKey(p.email)
    if (email === '') continue
    const key = keyOrNull(email)
    if (key !== null && !byKey.has(key)) byKey.set(key, { email, key, display_name: p.displayName ?? null, oid: p.oid ?? null })
  }
  const restored = new Map<string, string>()
  if (byKey.size === 0) return restored
  const rows = await tx.execute<{ id: string; email: string }>(sql`
    UPDATE teammate t
       SET email = n.email, display_name = n.display_name,
           email_key = NULL, personal_removed_at = NULL, last_sync_at = now()
      FROM jsonb_to_recordset(${JSON.stringify([...byKey.values()])}::jsonb) AS n(email text, key text, display_name text, oid text)
     WHERE t.email_key = n.key AND t.personal_removed_at IS NOT NULL AND NOT t.provisional
       AND (n.oid IS NULL OR t.entra_oid = n.oid OR t.entra_oid LIKE 'bill:%')
       AND ${noLiveHolder(sql`n.email`)}
     RETURNING t.id::text AS id, n.email AS email`)
  for (const r of rows) restored.set(r.email, r.id)
  return restored
}

// why(invariant): a removed person whose directory id is in the roster just read is back in the directory, so their row is refilled from the roster in the same transaction as the roster.
export async function restoreRemovedFromRoster(tx: Db): Promise<number> {
  const rows = await tx.execute<{ id: string }>(sql`
    UPDATE teammate t
       SET email = lower(COALESCE(r.mail, r.upn)), display_name = r.display_name,
           email_key = NULL, personal_removed_at = NULL, last_sync_at = now()
      FROM directory_roster r
     WHERE r.oid = t.entra_oid AND t.personal_removed_at IS NOT NULL AND NOT t.provisional
       AND COALESCE(r.mail, r.upn) IS NOT NULL
       AND ${noLiveHolder(sql`lower(COALESCE(r.mail, r.upn))`)}
     RETURNING t.id::text AS id`)
  return [...rows].length
}
