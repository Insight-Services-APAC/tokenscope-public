import { describe, it, expect } from 'vitest'
import { relabelSessionAsPerson } from '../../../server/work/relabel'
import { capturingTx, type Issued } from '../server/sql-capture'

const ME = '9a1e0000-0000-4000-8000-000000000001'
const SESSION = '9a1e0000-0000-4000-8000-000000000002'
const NOW = new Date('2026-12-22T10:00:00.000Z')
const UNTIL = '2026-12-22T10:00:00.000000Z'
const REPO = 'a'.repeat(64)

async function run(last?: Record<string, unknown>, recent = true, emitted: string | null = null) {
  const { tx, issued } = capturingTx((q: Issued) => {
    if (q.text.includes('AS recent')) return [{ recent, folder_default: emitted }]
    if (q.text.includes('AS until')) return last ? [{ ...last, until: UNTIL }] : []
    return []
  })
  const result = await relabelSessionAsPerson(tx, ME, SESSION, 'Development', NOW)
  return { result, issued, inserted: issued.find((q) => q.text.startsWith('INSERT INTO work_stretch'))!.params }
}

const writesOwnTag = (issued: Issued[]) =>
  issued.some((q) => /^(INSERT|UPDATE|DELETE)/.test(q.text) && q.text.includes('session_assignment'))

describe('relabelSessionAsPerson', () => {
  it('reads the label in force before it writes, relabels rows only up to then, and never writes the own tag', async () => {
    const { result, issued } = await run({ activity: 'Review', use_case: null, work_item: null, source: 'detection', repo_fingerprint: null })
    expect(result.until).toBe(UNTIL)
    const read = issued.findIndex((q) => q.text.includes('AS until'))
    const rows = issued.findIndex((q) => q.text.startsWith('UPDATE attribution_record'))
    expect(read).toBeGreaterThan(-1)
    expect(rows).toBeGreaterThan(read)
    expect(issued[rows]!.text).toMatch(/ts_event < \$\d+::timestamptz/)
    expect(issued[rows]!.params).toContain(UNTIL)
    expect(writesOwnTag(issued)).toBe(false)
  })

  it.each([
    ['a label', { activity: 'Review', use_case: 'PR review', work_item: 'repo#1', source: 'person', repo_fingerprint: REPO }, ['Review', 'PR review', 'repo#1', 'person', UNTIL, REPO]],
    ['Release', { activity: 'Release', use_case: 'deploy', work_item: 'repo#1', source: 'orchestrator', repo_fingerprint: REPO }, [null, null, 'repo#1', 'detection', UNTIL, REPO]],
    ['nothing', undefined, [null, null, null, 'detection', NOW.toISOString(), null]],
  ])('after %s, puts back what the session was labelled', async (_name, last, back) => {
    const { inserted } = await run(last, true, last ? 'Testing' : null)
    expect(inserted.slice(0, 3)).toEqual([ME, SESSION, 'Development'])
    expect(inserted.slice(5)).toEqual(back)
  })

  it.each([
    ['the folder default its latest row carried', 'Testing', 'Testing'],
    ['a Release folder default as unlabelled', 'Release', null],
  ])('with no earlier stretch, puts back %s, read before the rows are relabelled', async (_name, emitted, activity) => {
    const { issued, inserted } = await run(undefined, true, emitted)
    expect(inserted.slice(5)).toEqual([activity, null, null, 'detection', NOW.toISOString(), null])
    const read = issued.findIndex((q) => q.text.includes('AS folder_default'))
    expect(issued[read]!.text).toMatch(/work_source IS NULL/)
    expect(read).toBeLessThan(issued.findIndex((q) => q.text.startsWith('UPDATE attribution_record')))
    expect(writesOwnTag(issued)).toBe(false)
  })

  it('refuses a session last used more than 7 days ago before it writes anything', async () => {
    await expect(run(undefined, false)).rejects.toMatchObject({ statusCode: 409 })
  })
})
