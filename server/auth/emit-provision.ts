// why(security): provision_emit never mints the durable emit credential, so it cannot enter the LLM context.
import { randomBytes, randomUUID } from 'node:crypto'
import { createError } from 'h3'
import type { H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { hashSessionToken } from './hmac'
import { advisoryGlobalCapLock, advisoryXactLock } from '../db/advisory-lock'
import { deviceIdleWindowEnd } from './oauth'
import { getPublicRequestURL, assertTrustedPublicOrigin } from '../utils/public-url'
import { currentServerDeployEnv } from '../../shared/env/deploy-env'
import type { CapExceeded } from './enroll-provision'
import { markDeviceConfirmed } from './first-use'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const EMIT_HANDOFF_TTL_MS = 5 * 60 * 1000

export const DEFAULT_MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = 50
export const DEFAULT_MAX_LIVE_EMIT_INSTANCES = 50_000

export function maxLiveInstancesPerTeammate(): number {
  const raw = Number(process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE
}
export function maxLiveInstancesGlobal(): number {
  const raw = Number(process.env.MAX_LIVE_EMIT_INSTANCES)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_LIVE_EMIT_INSTANCES
}

export interface ProvisioningTeammate {
  teammateId: string
  principalOid: string
  email: string | null
  regionId: string
  orgUnitId: string
}

export async function loadProvisioningTeammate(
  db: Db,
  teammateId: string,
): Promise<ProvisioningTeammate | null> {
  const rows = await db.execute<{
    entra_oid: string
    email: string | null
    region_id: string
    org_unit_id: string
  }>(sql`
    SELECT entra_oid, email, region_id::text AS region_id, org_unit_id::text AS org_unit_id
      FROM teammate WHERE id = ${teammateId}::uuid LIMIT 1
  `)
  const row = [...rows][0]
  if (!row) return null
  return {
    teammateId,
    principalOid: row.entra_oid,
    email: row.email,
    regionId: row.region_id,
    orgUnitId: row.org_unit_id,
  }
}

export type EmitTool = 'claude-code' | 'copilot-cli'

export const EMIT_TOOLS = ['claude-code', 'copilot-cli'] as const satisfies readonly EmitTool[]

export function requireEmitTool(stored: string | null | undefined): EmitTool {
  const tool = stored ?? 'claude-code'
  if ((EMIT_TOOLS as readonly string[]).includes(tool)) return tool as EmitTool
  throw createError({
    statusCode: 409,
    statusMessage: `This device is bound to an unrecognised tool, so no emit configuration can be built for it; re-run provision_emit to mint a fresh device.`,
  })
}

export async function locateOrCreateInstance(
  tx: Db,
  tm: ProvisioningTeammate,
  instanceId: string | undefined,
  tool: EmitTool = 'claude-code',
  deployEnv: string = currentServerDeployEnv(),
): Promise<{ instanceId: string; reused: boolean } | CapExceeded> {
  const currentEnv = deployEnv?.trim() || null

  await tx.execute(advisoryXactLock('instance', instanceId ?? tm.teammateId))

  const placedRows = await tx.execute<{ region_id: string; org_unit_id: string }>(sql`
    SELECT region_id::text AS region_id, org_unit_id::text AS org_unit_id
      FROM teammate WHERE id = ${tm.teammateId}::uuid
       FOR NO KEY UPDATE
  `)
  const placed = [...placedRows][0]
  const regionId = placed?.region_id ?? tm.regionId
  const orgUnitId = placed?.org_unit_id ?? tm.orgUnitId

  if (instanceId) {
    const existing = await tx.execute<{
      instance_id: string
      deployment_env: string | null
      tool: string | null
    }>(sql`
      SELECT instance_id::text AS instance_id, deployment_env, tool
        FROM instance_attestation
       WHERE instance_id = ${instanceId}::uuid
         AND teammate_id = ${tm.teammateId}::uuid
         AND ts_actual_end IS NULL
         AND ts_purged IS NULL
       LIMIT 1
         FOR UPDATE
    `)
    const row = [...existing][0]
    if (row) {
      const storedEnv = row.deployment_env?.trim() || null
      const storedTool = row.tool?.trim() || null
      if (storedTool !== null && storedTool !== tool) {
        throw createError({
          statusCode: 409,
          statusMessage: `This device id is already provisioned for '${storedTool}'; omit instance_id to mint a fresh device for '${tool}'. Re-provisioning it under a different tool would revoke the '${storedTool}' credential.`,
        })
      }
      if (storedEnv !== null && currentEnv !== null && storedEnv !== currentEnv) {
        throw createError({
          statusCode: 409,
          statusMessage:
            'This device id belongs to a different TokenScope environment; omit instance_id to mint a fresh device for this environment.',
        })
      }
      if (storedEnv === null && currentEnv !== null) {
        await tx.execute(sql`
          UPDATE instance_attestation
             SET deployment_env = ${currentEnv}
           WHERE instance_id = ${row.instance_id}::uuid
             AND deployment_env IS NULL
        `)
      }
      // why(security): an unreadable stored tool fails closed; adopting the caller tool would rotate the credential of a device we cannot prove owned.
      if (storedTool === null) {
        throw createError({
          statusCode: 409,
          statusMessage: `This device id has no readable tool binding, so re-provisioning it could revoke another CLI's credential; omit instance_id to mint a fresh device for '${tool}'.`,
        })
      }
      await tx.execute(sql`
        UPDATE instance_attestation
           SET ts_expected_end = GREATEST(ts_expected_end, ${deviceIdleWindowEnd()}),
               region_id = ${regionId}::uuid,
               org_unit_id = ${orgUnitId}::uuid
         WHERE instance_id = ${row.instance_id}::uuid
      `)
      return { instanceId: row.instance_id, reused: true }
    }
  }

  // why(security): the teammate lock is taken before counting, or a caller varying the instance id bypasses both caps.
  await tx.execute(advisoryXactLock('principal', tm.teammateId))

  await tx.execute(advisoryGlobalCapLock('confirmed'))

  const liveRows = await tx.execute<{ count: string }>(sql`
    SELECT COUNT(*)::text AS count FROM instance_attestation
     WHERE teammate_id = ${tm.teammateId}::uuid AND ts_actual_end IS NULL AND ts_purged IS NULL
  `)
  if (Number([...liveRows][0]?.count ?? 0) >= maxLiveInstancesPerTeammate()) {
    return { capExceeded: true }
  }
  // why(security): the confirmed filter keeps unauthenticated provisional rows from filling the authenticated cap.
  const globalRows = await tx.execute<{ count: string }>(sql`
    SELECT COUNT(*)::text AS count FROM instance_attestation
     WHERE identity_state = 'confirmed' AND ts_actual_end IS NULL AND ts_purged IS NULL
  `)
  if (Number([...globalRows][0]?.count ?? 0) >= maxLiveInstancesGlobal()) {
    return { capExceeded: true }
  }

  const newId = randomUUID()
  await tx.execute(sql`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, tool,
       ts_expected_end, region_id, org_unit_id, attestation_state, deployment_env)
    VALUES (${newId}::uuid, ${tm.principalOid}, ${tm.email}, ${tm.teammateId}::uuid, ${tool},
            ${deviceIdleWindowEnd()}, ${regionId}::uuid, ${orgUnitId}::uuid,
            'unassigned', ${currentEnv})
  `)
  await markDeviceConfirmed(tx as never, tm.teammateId)
  return { instanceId: newId, reused: false }
}

export async function revokePriorHandoffsForInstance(db: Db, instanceId: string): Promise<void> {
  await db.execute(sql`
    UPDATE emit_handoff SET consumed_at = now()
     WHERE instance_id = ${instanceId}::uuid AND consumed_at IS NULL
  `)
}

export interface MintedHandoff {
  code: string
  expiresAt: Date
}

export async function mintEmitHandoff(
  db: Db,
  teammateId: string,
  instanceId: string,
): Promise<MintedHandoff> {
  const code = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + EMIT_HANDOFF_TTL_MS)
  await db.execute(sql`
    INSERT INTO emit_handoff (code_hash, teammate_id, instance_id, expires_at)
    VALUES (${hashSessionToken(code)}, ${teammateId}::uuid, ${instanceId}::uuid,
            ${expiresAt.toISOString()}::timestamptz)
  `)
  return { code, expiresAt }
}

export interface ConsumedHandoff {
  teammateId: string
  instanceId: string
}

export async function consumeEmitHandoff(db: Db, rawCode: string): Promise<ConsumedHandoff | null> {
  const codeHash = hashSessionToken(rawCode)
  await db.execute(sql`
    SELECT 1 FROM instance_attestation
     WHERE instance_id = (SELECT instance_id FROM emit_handoff WHERE code_hash = ${codeHash})
       FOR UPDATE
  `)
  const rows = await db.execute<{ teammate_id: string; instance_id: string }>(sql`
    UPDATE emit_handoff SET consumed_at = now()
     WHERE code_hash = ${codeHash}
       AND consumed_at IS NULL
       AND expires_at > now()
    RETURNING teammate_id::text AS teammate_id, instance_id::text AS instance_id
  `)
  const row = [...rows][0]
  if (!row) return null
  return { teammateId: row.teammate_id, instanceId: row.instance_id }
}

export interface OtelBundle {
  OTEL_LOGS_EXPORTER: 'otlp'
  OTEL_METRICS_EXPORTER: 'none'
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: string
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/protobuf'
  otel_headers_helper_url: string
  OTEL_RESOURCE_ATTRIBUTES: string
}

export interface CopilotBundle {
  TOKENSCOPE_BEARER_ENDPOINT: string
  TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: string
  TOKENSCOPE_OAUTH_CLIENT_ID: string
  TOKENSCOPE_LOGS_ENDPOINT: string
  COPILOT_OTEL_FILE_EXPORTER_PATH: string
  OTEL_RESOURCE_ATTRIBUTES: string
  instance_id: string
}

export function buildOtelBundle(
  event: H3Event,
  instanceId: string,
  projectCodeHash: string | null,
  tool: EmitTool = 'claude-code',
): { bearerEndpoint: string; oauthTokenEndpoint: string; bundle: OtelBundle | CopilotBundle } {
  // why(security): asserted again so a future caller cannot bake an untrusted origin into a durable credential.
  assertTrustedPublicOrigin(event)
  const origin = getPublicRequestURL(event).origin
  const bearerEndpoint = `${origin}/api/v1/instances/${instanceId}/bearer`
  const oauthTokenEndpoint = `${origin}/api/v1/oauth/token`
  const logsEndpoint =
    process.env.NUXT_AZURE_MONITOR_LOGS_ENDPOINT ??
    (process.env.NUXT_AZURE_MONITOR_ENDPOINT
      ? `${process.env.NUXT_AZURE_MONITOR_ENDPOINT}/v1/logs`
      : `${origin}/azmon-stub/v1/logs`)

  if (tool === 'copilot-cli') {
    // why(provider): the server cannot know the client home; send a home-agnostic path and let the redeem helper resolve it.
    const otelFilePath = '~/.tokenscope/copilot-otel.jsonl'
    const resourceAttrs = projectCodeHash
      ? `tokenscope.instance_id=${instanceId},project.code_hash=${projectCodeHash},tool=copilot-cli`
      : `tokenscope.instance_id=${instanceId},tool=copilot-cli`
    return {
      bearerEndpoint,
      oauthTokenEndpoint,
      bundle: {
        TOKENSCOPE_BEARER_ENDPOINT: bearerEndpoint,
        TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: oauthTokenEndpoint,
        TOKENSCOPE_OAUTH_CLIENT_ID: process.env.NUXT_OAUTH_CLIENT_ID ?? '',
        TOKENSCOPE_LOGS_ENDPOINT: logsEndpoint,
        COPILOT_OTEL_FILE_EXPORTER_PATH: otelFilePath,
        OTEL_RESOURCE_ATTRIBUTES: resourceAttrs,
        instance_id: instanceId,
      } satisfies CopilotBundle,
    }
  }

  const resourceAttrs = projectCodeHash
    ? `tokenscope.instance_id=${instanceId},project.code_hash=${projectCodeHash},tool=claude-code`
    : `tokenscope.instance_id=${instanceId},tool=claude-code`
  return {
    bearerEndpoint,
    oauthTokenEndpoint,
    bundle: {
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: logsEndpoint,
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/protobuf',
      otel_headers_helper_url: bearerEndpoint,
      OTEL_RESOURCE_ATTRIBUTES: resourceAttrs,
    } satisfies OtelBundle,
  }
}

export async function issueInstanceEmitCredential(
  db: Db,
  teammateId: string,
  instanceId: string,
  issue: (
    db: Db,
    teammateId: string,
  ) => Promise<{ clientId: string; tokens: { refresh_token: string } }>,
): Promise<{ clientId: string; refreshToken: string }> {
  return db.transaction(async (tx) =>
    issueInstanceEmitCredentialTx(tx as unknown as Db, teammateId, instanceId, issue),
  )
}

export async function issueInstanceEmitCredentialTx(
  tx: Db,
  teammateId: string,
  instanceId: string,
  issue: (
    db: Db,
    teammateId: string,
  ) => Promise<{ clientId: string; tokens: { refresh_token: string } }>,
): Promise<{ clientId: string; refreshToken: string }> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${instanceId}))`)
  // why(security): bind only to a live device under its row lock, so a concurrent end revokes what this bind mints.
  const live = await tx.execute(sql`
    SELECT 1 FROM instance_attestation
     WHERE instance_id = ${instanceId}::uuid
       AND teammate_id = ${teammateId}::uuid
       AND ts_actual_end IS NULL
       AND ts_purged IS NULL
       FOR UPDATE
  `)
  if ([...live].length === 0) {
    throw createError({
      statusCode: 409,
      statusMessage: 'This device has ended; run setup again to enrol a fresh device.',
    })
  }
  await tx.execute(sql`
    UPDATE oauth_token SET revoked_at = now()
     WHERE instance_id = ${instanceId}::uuid
       AND revoked_at IS NULL
       AND scope = 'tokenscope.emit'
  `)
  const cred = await issue(tx, teammateId)
  await tx.execute(sql`
    UPDATE oauth_token SET instance_id = ${instanceId}::uuid
     WHERE refresh_token_hash = ${hashSessionToken(cred.tokens.refresh_token)}
  `)
  return { clientId: cred.clientId, refreshToken: cred.tokens.refresh_token }
}
