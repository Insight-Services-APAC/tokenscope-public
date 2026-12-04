import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { isPersonaOverrideAllowed } from '../../../../utils/auth'
import { currentServerDeployEnv, isDemoCapableEnv } from '../../../../../shared/env/deploy-env'
import { signInTenantId } from '../../../../m365/tenant'
import { getSessionStoreHealth, type StorageLike } from '../../../../utils/session-store-health'

interface RegionRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')

  let region: { id: string; code: string; displayName: string } | null = null
  if (session.regionId) {
    const rows = await withRequestRls(event, async (tx) =>
      tx.execute<RegionRow>(sql`
        SELECT id::text AS id, code, display_name
        FROM region WHERE id = ${session.regionId}::uuid LIMIT 1
      `),
    )
    const row = [...rows][0]
    if (row) {
      region = { id: row.id, code: row.code, displayName: row.display_name }
    }
  }

  const commitShaRaw = process.env.GIT_COMMIT_SHA
  const commitSha = commitShaRaw && commitShaRaw !== 'unknown'
    ? commitShaRaw
    : null

  let storage: StorageLike | null
  try {
    storage = useStorage() as unknown as StorageLike
  } catch {
    storage = null
  }
  const sessionStore = await getSessionStoreHealth(storage)

  return {
    sessionStore,
    auth: {
      devMode: process.env.NUXT_OIDC_AUTH_DEV_MODE === 'true',
      allowPersonaOverride: isPersonaOverrideAllowed(),
      bootstrapAdminConfigured: Boolean(process.env.NUXT_BOOTSTRAP_ADMIN_EMAIL),
      deployEnv: currentServerDeployEnv(),
      demoCapable: isDemoCapableEnv(currentServerDeployEnv()),
    },
    build: {
      commitSha,
    },
    entra: {
      tenantId: process.env.NUXT_OIDC_PROVIDERS_ENTRA_TENANT_ID || signInTenantId() || '',
      clientId: process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID ?? '',
      signInCredentialSet: Boolean(process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET),
      redirectUri: process.env.NUXT_OIDC_PROVIDERS_ENTRA_REDIRECT_URI ?? '',
    },
    features: {} as Record<string, boolean>,
    region,
    nodeEnv: process.env.NODE_ENV ?? 'development',
  }
})
