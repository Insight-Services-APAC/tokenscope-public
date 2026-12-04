import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type { ReconcileProvider } from './types'

type Db = PostgresJsDatabase<Record<string, unknown>>

const CREDENTIAL_SECRET_NAME_RE = /^[a-z0-9-]{3,64}$/

const ENV_PREFIX: Record<ReconcileProvider, string> = {
  anthropic: 'NUXT_ANTHROPIC_KEY_',
  github: 'NUXT_GITHUB_PAT_',
}

const GITHUB_APP_KEY_PREFIX = 'NUXT_GITHUB_APP_KEY_'

export function envKeyForSecret(provider: ReconcileProvider, secretName: string): string | null {
  if (!CREDENTIAL_SECRET_NAME_RE.test(secretName)) return null
  return `${ENV_PREFIX[provider]}${secretName.toUpperCase().replace(/-/g, '_')}`
}

export function envKeyForGithubAppKey(secretName: string): string | null {
  if (!CREDENTIAL_SECRET_NAME_RE.test(secretName)) return null
  return `${GITHUB_APP_KEY_PREFIX}${secretName.toUpperCase().replace(/-/g, '_')}`
}

export function readSecret(provider: ReconcileProvider, secretName: string | null | undefined): string | null {
  if (!secretName) return null
  const env = envKeyForSecret(provider, secretName)
  if (!env) return null
  return process.env[env] ?? null
}

export function readGithubAppKey(secretName: string | null | undefined): string | null {
  if (!secretName) return null
  const env = envKeyForGithubAppKey(secretName)
  if (!env) return null
  return process.env[env] ?? null
}

export type CredentialKind = 'github-pat' | 'github-app'

export interface ResolvedCredential {
  secretName: string
  value: string
  level: 'org' | 'enterprise'
  kind?: CredentialKind
  appId?: string
  appKeyMirrorWarning?: boolean
  apiKind?: 'enterprise-analytics' | 'claude-code-admin' | null
}

export class MissingGithubAppKeyError extends Error {
  constructor(
    public readonly enterpriseSlug: string,
    public readonly secretName: string,
  ) {
    super(
      `github enterprise '${enterpriseSlug}' is configured for App mode (github_app_id set) ` +
        `but no App private key is wired for credential_secret_name '${secretName}' ` +
        `(expected env ${envKeyForGithubAppKey(secretName) ?? '<malformed-secret-name>'}). ` +
        `Refusing to fall back to the PAT path — that would be a green run with zero attribution.`,
    )
    this.name = 'MissingGithubAppKeyError'
  }
}

export async function resolveOrgCredential(
  db: Db,
  args: { provider: ReconcileProvider; externalOrgId: string },
): Promise<ResolvedCredential | null> {
  const rows = await db.execute<{
    org_secret: string | null
    ent_secret: string | null
    api_kind: string | null
  }>(sql`
    SELECT po.credential_secret_name AS org_secret,
           pe.credential_secret_name AS ent_secret,
           po.api_kind AS api_kind
    FROM provider_org po
    LEFT JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
    WHERE po.provider = ${args.provider} AND lower(po.external_org_id) = lower(${args.externalOrgId})
    LIMIT 1
  `)
  const row = rows[0]
  if (!row) return null
  const apiKind: ResolvedCredential['apiKind'] =
    row.api_kind === 'enterprise-analytics' || row.api_kind === 'claude-code-admin'
      ? row.api_kind
      : null
  const candidates: ReadonlyArray<[string | null, 'org' | 'enterprise']> = [
    [row.org_secret, 'org'],
    [row.ent_secret, 'enterprise'],
  ]
  for (const [secretName, level] of candidates) {
    const value = readSecret(args.provider, secretName)
    if (value && secretName) return { secretName, value, level, apiKind }
  }
  return null
}

export async function resolveEnterpriseCredential(
  db: Db,
  args: { provider: ReconcileProvider; externalId: string },
): Promise<ResolvedCredential | null> {
  const rows = await db.execute<{ ent_secret: string | null; github_app_id: string | null }>(sql`
    SELECT credential_secret_name AS ent_secret, github_app_id
    FROM provider_enterprise
    WHERE provider = ${args.provider} AND lower(external_id) = lower(${args.externalId})
    LIMIT 1
  `)
  const row = rows[0]
  if (!row) return null
  const secretName = row.ent_secret

  const appId = args.provider === 'github' ? (row.github_app_id?.trim() || null) : null
  if (appId) {
    const appKey = readGithubAppKey(secretName)
    if (!appKey || !secretName) {
      throw new MissingGithubAppKeyError(args.externalId, secretName ?? '<unset>')
    }
    return { secretName, value: appKey, level: 'enterprise', kind: 'github-app', appId }
  }

  const value = readSecret(args.provider, secretName)
  if (!value || !secretName) return null

  const appKeyMirrorWarning = args.provider === 'github' && readGithubAppKey(secretName) != null
  if (appKeyMirrorWarning) {
    consola.warn(
      `[credentials] github enterprise '${args.externalId}' (credential_secret_name '${secretName}') has an ` +
        'App private key wired but github_app_id is NULL — selecting the PAT path. If App mode was intended, ' +
        'set provider_enterprise.github_app_id.',
    )
  }
  return { secretName, value, level: 'enterprise', kind: 'github-pat', appKeyMirrorWarning }
}
