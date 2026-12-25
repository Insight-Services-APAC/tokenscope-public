import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ALERT_KINDS, RETIRED_CATEGORIES } from '../../../server/alerts/kinds'

const SQL = readFileSync(resolve(__dirname, '../../../drizzle/migrations/0194_alert_inbox_upgrade.sql'), 'utf8')

function categoriesAfter(marker: string): string[] {
  const from = SQL.indexOf(marker)
  expect(from, `marker "${marker}" not in the migration`).toBeGreaterThan(-1)
  const m = /category IN \(([^)]*)\)/.exec(SQL.slice(from))
  expect(m).not.toBeNull()
  return [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort()
}

const DECLARED_LATER = ['feedback-new', 'feedback-github']

describe('migration 0194 closes exactly the kinds kinds.ts says', () => {
  it('every page kind, and nothing about the person', () => {
    const pageKinds = ALERT_KINDS.filter((k) => k.output === 'page' && !('preview' in k) && !DECLARED_LATER.includes(k.kind)).map((k) => k.kind).sort()
    expect(categoriesAfter('-- 1. Work moved to pages.')).toEqual(pageKinds)
  })

  it('every retired category', () => {
    expect(categoriesAfter('-- 2. Retired categories')).toEqual([...RETIRED_CATEGORIES].sort())
  })

  it('collapses before it creates the one-live-item index', () => {
    expect(SQL.indexOf('-- 3. About you')).toBeLessThan(SQL.indexOf('CREATE UNIQUE INDEX inbox_item_one_live_per_kind'))
  })
})
