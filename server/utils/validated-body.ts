import { createError, getQuery, readBody, type H3Event } from 'h3'
import { z, type ZodType } from 'zod'

const VALIDATION_TYPE = 'https://tokenscope.example.com/errors/validation'

export function failValidation(error: z.ZodError): never {
  const issue = error.issues[0]
  const path = issue?.path.filter((p) => p !== '').join('.') ?? ''
  const detail = issue ? `${path ? `${path}: ` : ''}${issue.message}` : 'invalid request'
  throw createError({
    statusCode: 400,
    statusMessage: detail,
    data: { type: VALIDATION_TYPE, title: 'Invalid request', status: 400, detail },
  })
}

export async function readValidated<S extends ZodType>(event: H3Event, schema: S): Promise<z.infer<S>> {
  const parsed = schema.safeParse(await readBody(event))
  if (!parsed.success) failValidation(parsed.error)
  return parsed.data
}

export async function getValidated<S extends ZodType>(event: H3Event, schema: S): Promise<z.infer<S>> {
  const parsed = schema.safeParse(getQuery(event))
  if (!parsed.success) failValidation(parsed.error)
  return parsed.data
}

export function lowercaseSlug(opts: { min?: number; max?: number; label?: string } = {}): ZodType<string> {
  const { min = 2, max = 40, label = 'value' } = opts
  return z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    z
      .string()
      .min(min, `${label} must be at least ${min} characters`)
      .max(max, `${label} must be at most ${max} characters`)
      .regex(/^[a-z0-9][a-z0-9-]*$/, `${label} must be lowercase letters, numbers and hyphens (e.g. global-it)`),
  ) as unknown as ZodType<string>
}
