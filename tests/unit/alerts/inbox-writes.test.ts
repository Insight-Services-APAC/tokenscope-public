import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const SERVER = join(ROOT, 'server')

const WRITES = [/\bdispatchInbox\s*\(/, /\binsert\s*\(\s*schema\.inboxItem\b/, /INSERT\s+INTO\s+(?:public\.)?inbox_item\b/i]

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.(ts|mts|js|mjs)$/.test(name) ? [p] : []
  })
}

function writers(): string[] {
  return walk(SERVER)
    .map((p) => relative(ROOT, p).split('\\').join('/'))
    .filter((rel) => !rel.startsWith('server/alerts/'))
    .filter((rel) => {
      const text = readFileSync(join(ROOT, rel), 'utf8')
      return WRITES.some((re) => re.test(text))
    })
    .sort()
}

describe('inbox writes stay inside server/alerts/', () => {
  const found = writers()

  it('no file outside the module writes inbox_item', () => {
    expect(found, 'report a condition or send a notice through server/alerts instead').toEqual([])
  })

  it('the check still sees a write: a raw insert outside the module would match', () => {
    expect(WRITES.some((re) => re.test('await db.execute(sql`INSERT INTO inbox_item (x) VALUES (1)`)'))).toBe(true)
    expect(WRITES.some((re) => re.test('await tx.insert(schema.inboxItem).values({})'))).toBe(true)
  })
})
