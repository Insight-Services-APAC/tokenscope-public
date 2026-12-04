// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

const dialect = new PgDialect()
const log: string[] = []
const OU = '9a1e0000-0000-4000-8000-000000000011'

vi.mock('h3', async (orig) => ({
  ...(await orig<typeof import('h3')>()),
  getRequestIP: () => undefined,
  getHeader: () => undefined,
}))
vi.mock('../../../server/auth/rbac', () => ({
  requireRole: async () => ({ teammateId: '9a1e0000-0000-4000-8000-000000000001' }),
}))
vi.mock('../../../server/auth/csrf', () => ({ assertSameOrigin: () => undefined }))
vi.mock('../../../server/utils/validated-body', () => ({
  readValidated: async () => ({ attribute: 'department', match_mode: 'exact', match_value: ' Sales ', org_unit_id: OU }),
}))
vi.mock('../../../server/db/audit', () => ({ recordAuditEvent: async () => undefined }))
vi.mock('../../../server/reconciliation/org-setup-read', () => ({ refreshOpenDecisionCount: async () => undefined }))
vi.mock('../../../server/reconciliation/directory-rule-target', () => ({
  resolveDirectoryRuleTarget: async () => {
    log.push('RESOLVE TARGET')
    return { regionId: OU, regionCode: 'r', orgUnitId: OU }
  },
}))
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: async (_e: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      execute: async (q: SQL) => {
        log.push(dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ').trim())
        return [{ id: OU }]
      },
    }),
}))

const { default: handler } = await import('../../../server/api/v1/admin/directory-region-rules.post')

describe('saving a directory region rule', () => {
  it('takes the advisory lock on the rule key before it reads or writes anything', async () => {
    await handler({ node: { req: { headers: {} } }, headers: new Headers(), context: {} } as never)
    expect(log[0]).toMatch(/^SELECT pg_advisory_xact_lock\(\$1::int, hashtext\(\$2\)::int\)$/)
    expect(log.indexOf('RESOLVE TARGET')).toBeGreaterThan(0)
    expect(log.findIndex((t) => /FROM directory_region_rule/.test(t))).toBeGreaterThan(0)
  })
})
