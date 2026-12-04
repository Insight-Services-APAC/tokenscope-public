import { createError, type H3Event } from 'h3'
import { requireRegionScope } from './rbac'
import type { Session } from '../utils/auth'

export async function requireActivityScope(
  event: H3Event,
  caller: Session,
  regionId: string | null,
): Promise<void> {
  if (regionId === null) {
    if (caller.role === 'admin') {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/forbidden',
          title: 'Global vocabulary is org-wide only',
          status: 403,
          detail:
            'Region admins cannot manage the global (standard) activity vocabulary. ' +
            'An Admin must do so.',
        },
      })
    }
    return
  }

  await requireRegionScope(event, regionId)
}
