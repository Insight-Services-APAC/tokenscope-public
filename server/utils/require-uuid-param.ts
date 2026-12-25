import { createError, getRouterParam, type H3Event } from 'h3'
import { z } from 'zod'

const UuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)

export function requireUuidParam(event: H3Event, name: string, label?: string): string {
  const what = label ?? name
  const parsed = UuidSchema.safeParse(getRouterParam(event, name))
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      statusMessage: `Invalid ${what}`,
      data: {
        type: 'https://tokenscope.example.com/errors/invalid-input',
        title: `Invalid ${what}`,
        status: 400,
        detail: `Expected a canonical UUID for '${name}' in the URL path.`,
      },
    })
  }
  // why(invariant): Postgres answers uuids in lower case, and keys built from this one are compared with those.
  return parsed.data.toLowerCase()
}
