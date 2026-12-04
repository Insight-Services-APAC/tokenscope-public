import { defineEventHandler, setResponseStatus } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { discoverAnthropicOrg } from '../../../../../anthropic/discover'
import { credentialSecretNameSchema } from '../../../../../reconciliation/provider-validation'

const Body = z.object({
  credentialSecretName: credentialSecretNameSchema,
})

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)

  const endpoint = process.env.NUXT_ANTHROPIC_API_ENDPOINT || undefined

  const result = await discoverAnthropicOrg(body.credentialSecretName, { endpoint })

  if (result.ok) {
    return {
      organizationId: result.organizationId,
      apiKindDetected: result.apiKindDetected,
      keyFormatLooksLike: result.keyFormatLooksLike,
    }
  }

  setResponseStatus(event, 422)
  return {
    reason: result.reason,
    ...(result.apiKindDetected ? { apiKindDetected: result.apiKindDetected } : {}),
    ...(result.keyFormatLooksLike ? { keyFormatLooksLike: result.keyFormatLooksLike } : {}),
  }
})
