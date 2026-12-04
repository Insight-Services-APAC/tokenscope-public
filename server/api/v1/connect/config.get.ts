import { defineEventHandler, setHeader } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { getClientConnectionPolicy } from '../../../db/client-connection'
import { trustedPublicOrigin } from '../../../utils/public-url'
import { servedMarketplaceUrlIfBuildable } from '../../../utils/plugin-marketplace'
import {
  CLAUDE_PLUGIN_DEFAULT_ORIGIN,
  COPILOT_PLUGIN_BUNDLED_ORIGIN,
  ORIGIN_NOT_PINNED_REASON,
  type ConnectConfig,
} from '../../../../shared/connect'

export default defineEventHandler(async (event): Promise<ConnectConfig> => {
  await requireAuth(event)
  setHeader(event, 'cache-control', 'no-store')
  const policy = await withRequestRls(event, (tx) => getClientConnectionPolicy(tx))
  const origin = trustedPublicOrigin(event)
  return {
    ...policy,
    origin,
    originMissingReason: origin ? null : ORIGIN_NOT_PINNED_REASON,
    mcpUrl: origin ? `${origin}/api/v1/mcp` : null,
    claudeBundledOrigin: CLAUDE_PLUGIN_DEFAULT_ORIGIN,
    copilotBundledOrigin: COPILOT_PLUGIN_BUNDLED_ORIGIN,
    claudeMarketplaceUrl: servedMarketplaceUrlIfBuildable(origin),
  }
})
