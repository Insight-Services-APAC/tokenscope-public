import { createError, defineEventHandler, setHeader } from 'h3'
import { trustedPublicOrigin } from '../../../utils/public-url'
import { PluginArchiveError, pluginArchiveFor, servedMarketplace } from '../../../utils/plugin-marketplace'
import { servedMarketplaceRefusal } from '../../../../shared/connect'

export default defineEventHandler((event) => {
  setHeader(event, 'cache-control', 'no-store')
  const origin = trustedPublicOrigin(event)
  const refusal = servedMarketplaceRefusal(origin)
  if (refusal || !origin) throw createError({ statusCode: 503, statusMessage: 'Marketplace unavailable', data: { detail: refusal } })
  try {
    return servedMarketplace(origin, pluginArchiveFor(origin))
  } catch (err) {
    if (err instanceof PluginArchiveError) {
      throw createError({ statusCode: 503, statusMessage: 'Marketplace unavailable', data: { detail: 'The plugin could not be packaged on this deployment.' } })
    }
    throw err
  }
})
