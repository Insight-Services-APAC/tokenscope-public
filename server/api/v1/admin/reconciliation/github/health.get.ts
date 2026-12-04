import { defineEventHandler, getValidatedQuery, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { getDb } from '../../../../../db'
import { computeGithubEnterpriseHealth, type GithubEnterpriseRow } from '../../../../../reconciliation/github-health'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const Query = z.object({ enterpriseId: z.string().regex(UUID_RE) })

interface Row extends Record<string, unknown> {
  id: string
  provider: string
  external_id: string
  github_app_id: string | null
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const query = await getValidatedQuery(event, (data) => {
    const parsed = Query.safeParse(data)
    if (!parsed.success) {
      throw createError({ statusCode: 400, statusMessage: 'invalid query parameter' })
    }
    return parsed.data
  })
  const db = getDb()

  const rows = await db.execute<Row>(sql`
    SELECT id::text AS id, provider, external_id, github_app_id
    FROM provider_enterprise
    WHERE id = ${query.enterpriseId}::uuid
    LIMIT 1
  `)
  const row = [...rows][0]
  if (!row) {
    throw createError({ statusCode: 404, statusMessage: 'Enterprise not found' })
  }
  if (row.provider !== 'github') {
    throw createError({
      statusCode: 400,
      statusMessage: 'Not a GitHub enterprise',
      data: {
        type: 'https://tokenscope.example.com/errors/validation',
        title: 'Not a GitHub enterprise',
        status: 400,
        detail: 'The verify probe is GitHub-only; Anthropic orgs use the anthropic health route.',
      },
    })
  }

  const ent: GithubEnterpriseRow = {
    enterpriseId: row.id,
    externalId: row.external_id,
    githubAppId: row.github_app_id,
  }
  return await computeGithubEnterpriseHealth(db, ent)
})
