// why(rls): audit_event is RLS-guarded; pass a handle carrying the RLS identity (a withRequestRls or withMachineRls tx), never the bare getDb() pool.
import net from 'node:net'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { auditEvent } from '../../drizzle/schema'

// why(security): the real actor under persona override comes from app.impersonator_oid, set in applyRlsContext; callers cannot pass or claim one.
const IMPERSONATOR_FROM_TX = sql`NULLIF(current_setting('app.impersonator_oid', true), '')`

export type AuditActor =
  | { actorTeammateId: string; actorSystem?: string | null }
  | { actorSystem: string; actorTeammateId?: string | null }

export type AuditEventInput = {
  eventType: string
  subjectKind?: string | null
  subjectId?: string | null
  payload: Record<string, unknown>
  ipAddress?: string | null
  userAgent?: string | null
} & AuditActor

export function normalizeInet(ip: string | null | undefined): string | null {
  if (!ip) return null
  const s = String(ip).trim()
  const v6 = s.match(/^\[([^\]]+)\](?::\d+)?$/)
  const v4 = s.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/)
  const candidate = v6?.[1] ?? v4?.[1] ?? s
  // why(security): validate with net.isIP and reject zone ids; inet refuses them, and a client-set header could otherwise suppress the audit row of its own refusal.
  if (candidate.includes('%')) return null
  return net.isIP(candidate) !== 0 ? candidate : null
}

export async function recordAuditEvent(
  tx: PostgresJsDatabase<Record<string, unknown>>,
  input: AuditEventInput,
): Promise<{ id: string }> {
  const [row] = await tx
    .insert(auditEvent)
    .values({
      eventType: input.eventType,
      actorTeammateId: input.actorTeammateId ?? null,
      actorSystem: input.actorSystem ?? null,
      subjectKind: input.subjectKind ?? null,
      subjectId: input.subjectId ?? null,
      payload: input.payload,
      ipAddress: normalizeInet(input.ipAddress),
      userAgent: input.userAgent ?? null,
      impersonatorOid: IMPERSONATOR_FROM_TX,
    })
    .returning({ id: auditEvent.id })

  if (!row) {
    throw new Error('recordAuditEvent: insert returned no row')
  }
  return { id: row.id }
}

// why(perf): insert in batches under Postgres's 65,535 bind-parameter limit (9 parameters a row).
export const AUDIT_INSERT_BATCH = 1000

export async function recordAuditEvents(
  tx: PostgresJsDatabase<Record<string, unknown>>,
  inputs: readonly AuditEventInput[],
): Promise<number> {
  if (inputs.length === 0) return 0
  let written = 0
  for (let i = 0; i < inputs.length; i += AUDIT_INSERT_BATCH) {
    written += await insertAuditBatch(tx, inputs.slice(i, i + AUDIT_INSERT_BATCH))
  }
  if (written !== inputs.length) {
    throw new Error(`recordAuditEvents: wrote ${written} of ${inputs.length} rows`)
  }
  return written
}

async function insertAuditBatch(
  tx: PostgresJsDatabase<Record<string, unknown>>,
  inputs: readonly AuditEventInput[],
): Promise<number> {
  const rows = await tx
    .insert(auditEvent)
    .values(
      inputs.map((input) => ({
        eventType: input.eventType,
        actorTeammateId: input.actorTeammateId ?? null,
        actorSystem: input.actorSystem ?? null,
        subjectKind: input.subjectKind ?? null,
        subjectId: input.subjectId ?? null,
        payload: input.payload,
        ipAddress: normalizeInet(input.ipAddress),
        userAgent: input.userAgent ?? null,
        impersonatorOid: IMPERSONATOR_FROM_TX,
      })),
    )
    .returning({ id: auditEvent.id })
  return rows.length
}
