import { createError } from 'h3'
import { pgErrorCode } from '../db/pg-error'

export type PgConstraintCode = '23505' | '23503' | '23P01'

export interface ConstraintMapping {
  status?: 404 | 409
  title: string
  detail: string
}

export function translatePgConstraintError(
  err: unknown,
  map: Partial<Record<PgConstraintCode, ConstraintMapping>>,
): never {
  const code = pgErrorCode(err)
  const mapping = code ? map[code as PgConstraintCode] : undefined
  if (!mapping) throw err

  const status = mapping.status ?? 409
  throw createError({
    statusCode: status,
    statusMessage: mapping.title,
    data: {
      type:
        status === 404
          ? 'https://tokenscope.example.com/errors/not-found'
          : 'https://tokenscope.example.com/errors/conflict',
      title: mapping.title,
      status,
      detail: mapping.detail,
    },
  })
}
