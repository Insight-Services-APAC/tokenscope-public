import { createHash, randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import * as schema from '../../drizzle/schema'
import { LocalCollectorReader } from '../../server/azure/reader'
import { runReadJoiner } from '../../server/workers/azure-monitor-reader'
import { runUsageRollup } from '../../server/workers/usage-rollup'

const DEFAULT_SPANS = [
  { tokens: 4_000_000, tokenType: 'input' },
  { tokens: 2_000_000, tokenType: 'output' },
]
const MODEL = 'claude-sonnet-4-6'

export interface EmitResult {
  sessionId: string
  spansEmitted: number
  attributionRowsWritten: number
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

export async function resolveTeammateIds(emails: string[]): Promise<Record<string, string>> {
  const dbUrl = process.env.DATABASE_URL
  if (!dbUrl) throw new Error('journey-emit: DATABASE_URL not set')
  const client = postgres(dbUrl, { max: 1, idle_timeout: 5 })
  const db = drizzle(client, { schema }) as unknown as PostgresJsDatabase<typeof schema>
  try {
    const out: Record<string, string> = {}
    for (const email of emails) {
      const rows = await db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM teammate WHERE email = ${email} LIMIT 1
      `)
      const row = [...rows][0]
      if (!row) throw new Error(`journey-emit: teammate not found for ${email}`)
      out[email] = row.id
    }
    return out
  } finally {
    await client.end({ timeout: 5 })
  }
}

interface ResolvedAssignment {
  teammate_id: string
  teammate_email: string
  region_id: string
  org_unit_id: string
  project_id: string
  project_code: string
  project_code_hash: string
  cost_owning_unit_id: string
}

// why(invariant): reports read a settled day from the rollup, which in a deployment the usage-rollup worker builds.
export async function rollUp(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL
  if (!dbUrl) throw new Error('journey-emit: DATABASE_URL not set')
  const client = postgres(dbUrl, { max: 1, idle_timeout: 5 })
  try {
    await runUsageRollup(drizzle(client, { schema }) as unknown as PostgresJsDatabase<typeof schema>)
  } finally {
    await client.end({ timeout: 5 })
  }
}

export async function emitSessionForAssignment(opts: {
  teammateEmail: string
  projectCode: string
  spans?: Array<{ tokens: number; tokenType: string }>
  at?: Date
}): Promise<EmitResult> {
  const dbUrl = process.env.DATABASE_URL
  const endpoint = process.env.NUXT_AZURE_MONITOR_ENDPOINT
  if (!dbUrl) throw new Error('journey-emit: DATABASE_URL not set')
  if (!endpoint) throw new Error('journey-emit: NUXT_AZURE_MONITOR_ENDPOINT not set')

  const client = postgres(dbUrl, { max: 1, idle_timeout: 5 })
  const db = drizzle(client, { schema }) as unknown as PostgresJsDatabase<typeof schema>
  const reader = new LocalCollectorReader(endpoint)

  try {
    const rows = await db.execute<ResolvedAssignment>(sql`
      SELECT t.id::text AS teammate_id,
             t.email AS teammate_email,
             t.region_id::text AS region_id,
             t.org_unit_id::text AS org_unit_id,
             p.id::text AS project_id,
             p.code AS project_code,
             p.code_hash AS project_code_hash,
             p.cost_owning_unit_id::text AS cost_owning_unit_id
      FROM teammate t, project p
      WHERE t.email = ${opts.teammateEmail} AND p.code = ${opts.projectCode}
      LIMIT 1
    `)
    const a = [...rows][0]
    if (!a) {
      throw new Error(
        `journey-emit: could not resolve teammate '${opts.teammateEmail}' + project '${opts.projectCode}'`,
      )
    }

    const sessionId = randomUUID()
    const baseTs = (opts.at ?? new Date()).getTime()
    const spans = (opts.spans ?? DEFAULT_SPANS).map((s, i) => ({
      tokens: s.tokens,
      tokenType: s.tokenType,
      model: MODEL,
      tsEvent: new Date(baseTs - i * 1000).toISOString(),
      sourceRunId: `journey-${sessionId.slice(0, 8)}-${i}`,
      projectCodeHash: a.project_code_hash,
      claudeSessionId: sessionId,
    }))

    const res = await fetch(`${endpoint}/admin/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, spans }),
    })
    if (!res.ok) {
      throw new Error(`journey-emit: /admin/ingest HTTP ${res.status}: ${await res.text()}`)
    }

    await db.execute(sql`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id,
         project_code_hash, raw_project_code, tool, session_token_hash,
         ts_start, region_id, org_unit_id, cost_owning_unit_id, attestation_state)
      VALUES (${sessionId}::uuid, ${'oid-journey-' + a.teammate_email.split('@')[0]},
              ${a.teammate_email}, ${a.teammate_id}::uuid, ${a.project_code_hash},
              ${a.project_code}, 'claude-code', ${sha256Hex('journey:' + sessionId)},
              NOW(), ${a.region_id}::uuid, ${a.org_unit_id}::uuid,
              ${a.cost_owning_unit_id}::uuid, 'attested')
      ON CONFLICT (instance_id) DO NOTHING
    `)

    const joiner = await runReadJoiner(db, reader, { sessionIds: [sessionId] })
    await rollUp()

    return {
      sessionId,
      spansEmitted: spans.length,
      attributionRowsWritten: joiner.attributionRowsWritten,
    }
  } finally {
    await client.end({ timeout: 5 })
  }
}
