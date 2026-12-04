import { sql, type SQL } from 'drizzle-orm'
import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  ALL_OFF,
  parseOfferedPreviews,
  type PreviewFeature,
  type PreviewSwitches,
} from '../../shared/preview-features'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export function offeredPreviews(env: NodeJS.ProcessEnv = process.env): PreviewFeature[] {
  return parseOfferedPreviews(env.NUXT_PREVIEW_FEATURES)
}

export function previewsOffered(env: NodeJS.ProcessEnv = process.env): boolean {
  return offeredPreviews(env).length > 0
}

type Raw = { m365_copilot: boolean; ai_budget: boolean; updated_by: string | null; updated_at: string | null }

export async function storedPreviewRow(
  db: AnyDb,
): Promise<{ switches: PreviewSwitches; updatedBy: string | null; updatedAt: string | null } | null> {
  const rows = await db.execute<Raw>(sql`
    SELECT m365_copilot, ai_budget, updated_by::text AS updated_by, updated_at::text AS updated_at
      FROM preview_feature_setting
     WHERE key = 'policy'
  `)
  const r = [...rows][0]
  if (!r) return null
  return {
    switches: { 'm365-copilot': r.m365_copilot, 'ai-budget': r.ai_budget },
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
  }
}

export async function previewSwitches(db: AnyDb, env: NodeJS.ProcessEnv = process.env): Promise<PreviewSwitches> {
  const offered = offeredPreviews(env)
  if (offered.length === 0) return { ...ALL_OFF }
  const row = await storedPreviewRow(db)
  const stored = row?.switches ?? ALL_OFF
  return {
    'm365-copilot': offered.includes('m365-copilot') && stored['m365-copilot'],
    'ai-budget': offered.includes('ai-budget') && stored['ai-budget'],
  }
}

export async function isPreviewOn(db: AnyDb, feature: PreviewFeature, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return (await previewSwitches(db, env))[feature]
}

function notFound(): never {
  throw createError({ statusCode: 404, statusMessage: 'Not Found' })
}

export async function requirePreviewOn(db: AnyDb, feature: PreviewFeature): Promise<void> {
  if (!(await isPreviewOn(db, feature))) notFound()
}

export function requirePreviewsOffered(): void {
  if (!previewsOffered()) notFound()
}

export class PreviewSwitchedOffError extends Error {
  constructor(readonly feature: PreviewFeature) {
    super(`preview feature ${feature} was switched off or changed during the run; nothing was written`)
    this.name = 'PreviewSwitchedOffError'
  }
}

export interface PreviewRunToken {
  feature: PreviewFeature
  on: boolean
  stamp: string | null
}

export async function previewRunToken(db: AnyDb, feature: PreviewFeature): Promise<PreviewRunToken> {
  const on = await isPreviewOn(db, feature)
  const row = await storedPreviewRow(db)
  return { feature, on, stamp: row?.updatedAt ?? null }
}

export async function assertPreviewStillOn(tx: AnyDb, token: PreviewRunToken): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM preview_feature_setting WHERE key = 'policy' FOR SHARE`)
  const row = await storedPreviewRow(tx)
  const unchanged = (row?.updatedAt ?? null) === token.stamp
  if (!token.on || !unchanged || !(await isPreviewOn(tx, token.feature))) {
    throw new PreviewSwitchedOffError(token.feature)
  }
}

export async function lockPreviewSetting(db: AnyDb): Promise<void> {
  await db.execute(sql`LOCK TABLE preview_feature_setting IN SHARE ROW EXCLUSIVE MODE`)
}

export async function upsertPreviewSwitches(
  db: AnyDb,
  next: PreviewSwitches,
  updatedBy: string,
): Promise<{ switches: PreviewSwitches; updatedBy: string | null; updatedAt: string | null }> {
  await db.execute(sql`
    INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget, updated_by, updated_at)
    VALUES ('policy', ${next['m365-copilot']}, ${next['ai-budget']}, ${updatedBy}::uuid, now())
    ON CONFLICT (key) DO UPDATE SET
      m365_copilot = EXCLUDED.m365_copilot,
      ai_budget = EXCLUDED.ai_budget,
      updated_by = EXCLUDED.updated_by,
      updated_at = EXCLUDED.updated_at
  `)
  return (await storedPreviewRow(db))!
}

export function visibleWorkerSql(column: SQL, hidden: readonly string[]): SQL {
  if (hidden.length === 0) return sql`TRUE`
  return sql`${column} NOT IN (${sql.join(
    hidden.map((h) => sql`${h}`),
    sql`, `,
  )})`
}
