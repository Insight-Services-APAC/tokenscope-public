import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { assertM365RunStillValid } from '../../../server/m365/run-guard'

const dialect = new PgDialect()
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

const STAMP = '2026-11-01 00:00:00+00'
const GENERATION = '2026-10-01 00:00:00+00'

function recorder() {
  const log: string[] = []
  const tx = {
    execute: async (q: SQL) => {
      const text = squash(dialect.sqlToQuery(q).sql)
      log.push(text)
      if (text.includes('FROM m365_tenant')) return [{ '?column?': 1 }]
      if (text.includes('SELECT m365_copilot')) {
        return [{ m365_copilot: true, ai_budget: false, updated_by: null, updated_at: STAMP }]
      }
      return []
    },
  }
  return { tx: tx as never, log }
}

describe('the M365 run guard takes its share locks in the routes lock order', () => {
  it('share-locks the preview setting row, then the tenant row', async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
    const { tx, log } = recorder()
    await assertM365RunStillValid(tx, {
      preview: { feature: 'm365-copilot', on: true, stamp: STAMP },
      tenantId: 'tenant-a',
      generation: GENERATION,
    })
    const preview = log.findIndex((t) => /FROM preview_feature_setting .*FOR SHARE$/.test(t))
    const tenant = log.findIndex((t) => /FROM m365_tenant .*FOR SHARE$/.test(t))
    expect(preview).toBe(0)
    expect(tenant).toBeGreaterThan(preview)
  })
})
