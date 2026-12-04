// why(security): the Front Door ID is public, so this is a topology sanity check; origin network restrictions are the boundary.
import { defineEventHandler, getHeader, createError, type H3Event } from 'h3'

const FRONT_DOOR_HEADER = 'x-azure-fdid'

// why(security): every excluded path skips the WAF; keep this list tight.
const EXCLUDED_PATHS = new Set<string>(['/api/health'])

// why(security): compare the router's raw path (event.path up to '?'); getRequestURL resolves dot segments and would read an MCP traversal as /api/health.
function routedPath(event: H3Event): string {
  const path = event.path
  const q = path.indexOf('?')
  return q === -1 ? path : path.slice(0, q)
}

function reject(path: string, headerPresent: boolean): never {
  console.warn(`[require-front-door] rejected request path=${path} headerPresent=${headerPresent}`)
  throw createError({
    statusCode: 403,
    statusMessage:
      'Direct access to the Container App is not permitted; route via Azure Front Door.',
    data: {
      type: 'https://tokenscope.example.com/errors/front-door-required',
      title: 'Front Door required',
      status: 403,
      detail:
        'This request did not arrive through the Azure Front Door distribution that fronts TokenScope. The Container App rejects direct-to-origin traffic. If you are an operator debugging from the *.azurecontainerapps.io URL, hit /api/health (excluded) or unset AZURE_FRONT_DOOR_ID locally.',
    },
  })
}

export default defineEventHandler((event) => {
  const expected = process.env.AZURE_FRONT_DOOR_ID
  const required = process.env.AZURE_FRONT_DOOR_REQUIRED === 'true'

  if (!expected || expected.length === 0) {
    if (!required) return
    const path = routedPath(event)
    if (EXCLUDED_PATHS.has(path)) return
    reject(path, false)
  }

  const path = routedPath(event)
  if (EXCLUDED_PATHS.has(path)) return

  const received = getHeader(event, FRONT_DOOR_HEADER)

  if (typeof received === 'string' && received === expected) return

  reject(path, typeof received === 'string')
})
