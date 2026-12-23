import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ROOT, SPEND_RULE, DERIVED_SPEND_SOURCES, checkSpendReads, countSpendNames, scanSpendReads, sourceFiles, type SpendBaselineEntry,
} from './spend-scan'

const baseline = (JSON.parse(readFileSync(join(__dirname, 'spend-readers-baseline.json'), 'utf8')) as {
  files: Record<string, SpendBaselineEntry>
}).files

describe('spend readers ratchet', () => {
  it('no file reads spend beyond its baseline', () => {
    const problems = checkSpendReads(scanSpendReads(), baseline)
    expect(problems, `${SPEND_RULE}\n${problems.join('\n')}`).toEqual([])
  })

  it('only the spend module names a bill view', () => {
    const bill = /\bv_finance_(bill_[a-z_]+|copilot_pool_chargeback|chargeback_month)\b|\bv_bill_line\b/
    const named = sourceFiles().filter((f) => bill.test(readFileSync(join(ROOT, f), 'utf8')))
    // why(invariant): the other two name the old pooled view only as the `source` label the drivers response has always carried.
    expect(named).toEqual([
      'server/reporting/engine/pooled-chargeback-axis.ts',
      'server/usage/spend/billed.ts',
      'shared/reports/types.ts',
    ])
  })

  it('names spend in every SQL form, derived sources included', () => {
    expect(DERIVED_SPEND_SOURCES).toEqual(expect.arrayContaining(['billed_unit_daily', 'v_teammate_usage_daily']))
    const forms = [
      'sql`SELECT 1 FROM v_complete_usage u`',
      "tx.execute('SELECT * FROM attribution_record')",
      'db.select().from(schema.attributionRecord)',
      'import { unaccountedUsage } from "x"',
      'JOIN v_finance_bill_chargeback f ON true',
      'FROM billed_unit_daily b',
      'FROM v_teammate_usage_daily d',
      '"actual_spend"',
    ]
    for (const f of forms) expect(countSpendNames(f), f).toBe(1)
    expect(countSpendNames('SELECT 1 FROM project')).toBe(0)
  })

  describe('the rules, on synthetic scans', () => {
    const scan = (label: string, n: number) => new Map([['server/a.ts', new Map([[label, n]])]])
    const migrate: Record<string, SpendBaselineEntry> = { 'server/a.ts': { class: 'to-migrate', count: 2 } }
    const writer: Record<string, SpendBaselineEntry> = {
      'server/a.ts': { class: 'writer', reason: 'writes the table', labels: { save: 1 } },
    }

    it('fails a new file', () => {
      expect(checkSpendReads(scan('read', 1), {}).join()).toContain(SPEND_RULE)
    })
    it('fails a to-migrate file whose count grows, and one whose count fell without the baseline', () => {
      expect(checkSpendReads(scan('read', 3), migrate).join()).toContain(SPEND_RULE)
      expect(checkSpendReads(scan('read', 1), migrate).join()).toContain('lower the baseline')
      expect(checkSpendReads(scan('read', 2), migrate)).toEqual([])
    })
    it('fails a new statement in a writer file, though the file is listed', () => {
      expect(checkSpendReads(scan('save', 1), writer)).toEqual([])
      expect(checkSpendReads(scan('listTotals', 1), writer).join()).toContain('new statement "listTotals"')
      expect(checkSpendReads(scan('save', 2), writer).join()).toContain(SPEND_RULE)
    })
    it('fails an exception with no reason and a stale row', () => {
      expect(checkSpendReads(scan('save', 1), { 'server/a.ts': { class: 'writer', labels: { save: 1 } } }).join()).toContain('without a reason')
      expect(checkSpendReads(new Map(), migrate).join()).toContain('no longer names spend')
    })
  })

  it('names spend in every SQL form: tagged sql, raw strings and drizzle identifiers', () => {
    const scanned = scanSpendReads()
    const labels = (f: string) => [...(scanned.get(f)?.values() ?? [])].reduce((a, b) => a + b, 0)
    expect(labels('server/usage/spend/surface.ts')).toBeGreaterThan(0)
    expect(labels('app/pages/admin/policies/provider-governance.vue')).toBeGreaterThan(0)
    expect([...scanned.keys()].some((f) => f.startsWith('shared/'))).toBe(true)
  })
})
