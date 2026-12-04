import {
  defineEventHandler,
  createError,
  setResponseHeader,
  getRequestHeader,
  toWebRequest,
  setResponseStatus,
  type H3Event,
} from 'h3'
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server'
import consola from 'consola'
import { clientAddress } from '../../../utils/client-address'
import { requireOAuthBearer } from '../../../auth/oauth-bearer'
import { createMcpServer, MCP_READ_SCOPE } from '../../../utils/mcp'
import {
  getPublicRequestURL,
  isPublicOriginTrusted,
  selfAddressableHosts,
  isSelfAddressableHost,
} from '../../../utils/public-url'

const logger = consola.withTag('api-mcp')

const mcpHandler = createMcpHandler(
  (ctx) =>
    createMcpServer(
      undefined,
      typeof ctx.authInfo?.extra?.publicOrigin === 'string'
        ? ctx.authInfo.extra.publicOrigin
        : undefined,
    ),
  {
    legacy: 'stateless',
    onerror: (err) => logger.warn(`MCP request rejected: ${err.message}`),
  },
)

function challenge(event: H3Event): void {
  const origin = getPublicRequestURL(event).origin
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource`
  setResponseHeader(event, 'WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl}"`)
}

export default defineEventHandler(async (event) => {
  const publicUrl = getPublicRequestURL(event)
  const behindFrontDoor = Boolean(process.env.AZURE_FRONT_DOOR_ID)
  const rawHost = getRequestHeader(event, 'host')
  const allowedHosts = selfAddressableHosts({
    publicHost: publicUrl.host,
    rawHost,
    behindFrontDoor,
  })
  if (!isSelfAddressableHost(allowedHosts, rawHost)) {
    const shown = (rawHost ?? '(absent)').slice(0, 120)
    logger.warn(
      `MCP request rejected: Host "${shown}" is not in the allowlist [${allowedHosts.join(', ')}]. ` +
        'If this host is legitimate, the deployment is fronted by a proxy this app does not know it is behind.',
    )
    setResponseStatus(event, 403)
    return {
      jsonrpc: '2.0',
      error: { code: -32000, message: `Invalid Host header: ${shown}` },
      id: null,
    }
  }

  let teammate
  try {
    teammate = await requireOAuthBearer(event)
  } catch {
    challenge(event)
    throw createError({ statusCode: 401, statusMessage: 'AUTH_REQUIRED' })
  }

  const granted = teammate.scope ? teammate.scope.split(' ').filter(Boolean) : []
  if (!granted.includes(MCP_READ_SCOPE)) {
    setResponseHeader(
      event,
      'WWW-Authenticate',
      `Bearer error="insufficient_scope", scope="${MCP_READ_SCOPE}"`,
    )
    throw createError({
      statusCode: 403,
      statusMessage: 'SCOPE_INSUFFICIENT',
      message: `Token requires the '${MCP_READ_SCOPE}' scope`,
    })
  }

  // why(security): exact origin match (scheme, host and port); the SDK's own helper compares hostnames only
  const originHeader = getRequestHeader(event, 'origin')
  if (originHeader && originHeader !== publicUrl.origin) {
    setResponseStatus(event, 403)
    return {
      jsonrpc: '2.0',
      error: { code: -32000, message: `Invalid Origin header: ${originHeader}` },
      id: null,
    }
  }

  const clientIp = clientAddress(event)
  const authInfo: AuthInfo = {
    token: '',
    clientId: teammate.clientId ?? 'tokenscope',
    scopes: granted,
    extra: {
      teammate,
      // why(security): the address is resolved here with the website's helper and trusted-proxy rules, never read from a header the client could set inside the MCP layer.
      ...(clientIp ? { clientIp } : {}),
      ...(isPublicOriginTrusted(event) ? { publicOrigin: publicUrl.origin } : {}),
    },
  }

  try {
    return await mcpHandler.fetch(toWebRequest(event), { authInfo })
  } catch (err) {
    logger.error('MCP request failed', {
      error: err instanceof Error ? err.message : String(err),
      teammateId: teammate.teammateId,
    })
    throw createError({
      statusCode: 500,
      statusMessage: 'MCP_ERROR',
      data: { message: 'MCP request processing failed' },
    })
  }
})
