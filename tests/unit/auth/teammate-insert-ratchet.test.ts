import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')

function serverFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (name.endsWith('.ts')) out.push(full)
    }
  }
  walk(join(ROOT, 'server'))
  return out
}

function unstatedInserts(file: string, text: string): string[] {
  const rel = relative(ROOT, file).split('\\').join('/')
  const lineOf = (index: number) => text.slice(0, index).split('\n').length
  const out: string[] = []
  for (const m of text.matchAll(/INSERT\s+INTO\s+teammate\s*\(([^)]*)\)/gi)) {
    if (!/\bsigned_in_at\b/.test(m[1]!)) out.push(`${rel}:${lineOf(m.index!)}`)
  }
  for (const m of text.matchAll(/\.insert\(\s*(?:schema\.)?teammate\s*\)/g)) {
    const values = text.slice(m.index!, m.index! + 1_500)
    const end = values.indexOf('.returning(') >= 0 ? values.indexOf('.returning(') : values.length
    if (!/\bsignedInAt\b/.test(values.slice(0, end))) out.push(`${rel}:${lineOf(m.index!)}`)
  }
  return out
}

describe('teammate insert ratchet', () => {
  it('every INSERT of a teammate in server/ states signed_in_at', () => {
    const unstated = serverFiles().flatMap((file) => unstatedInserts(file, readFileSync(file, 'utf8')))
    expect(
      unstated,
      'name signed_in_at in the column list: NULL for a row not created by a sign-in, now() for one that is',
    ).toEqual([])
  })

  it('finds the inserts it is meant to guard', () => {
    const sites = serverFiles().filter((file) => {
      const text = readFileSync(file, 'utf8')
      return /INSERT\s+INTO\s+teammate\s*\(/i.test(text) || /\.insert\(\s*(?:schema\.)?teammate\s*\)/.test(text)
    })
    expect(sites.length).toBeGreaterThanOrEqual(4)
  })

  it('catches an insert that leaves the column out', () => {
    expect(unstatedInserts(join(ROOT, 'server', 'x.ts'), 'sql`INSERT INTO teammate (entra_oid, email) VALUES (1, 2)`')).toEqual([
      'server/x.ts:1',
    ])
    expect(
      unstatedInserts(join(ROOT, 'server', 'x.ts'), 'db.insert(schema.teammate).values({ email }).returning({ id })'),
    ).toEqual(['server/x.ts:1'])
    expect(
      unstatedInserts(
        join(ROOT, 'server', 'x.ts'),
        'sql`INSERT INTO teammate (entra_oid, email, signed_in_at) VALUES (1, 2, NULL)`',
      ),
    ).toEqual([])
  })
})
