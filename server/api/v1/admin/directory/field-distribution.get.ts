import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { sampleDirectoryUsers } from '../../../../azure/directory'
import { computeFieldDistribution } from '../../../../../shared/placement/field-distribution'

const Query = z.object({
  sample: z.coerce.number().int().min(10).max(999).default(200),
})

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')

  const { sample } = await getValidatedQuery(event, Query.parse)

  const users = await sampleDirectoryUsers(sample)
  const dist = computeFieldDistribution(users)

  return {
    sampled: users.length,
    requested: sample,
    representative: false,
    ...dist,
  }
})
