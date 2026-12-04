// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const SCANNED = ['server', 'drizzle', 'shared']

const CLAIM = /(not in|out of|outside|omitted from|excluded from|keeps? [^.]*? out of)\s+(the\s+)?(phase-?\d+\s+)?FORCE\s+set/i

const REFUTATION =
  /\bNOT\s+"|protects? nothing|is not protection|would not have helped|would not help|is false|ENABLE[`'"\s]+alone|binds?[`'"\s]+the[`'"\s]+owner/i

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.nuxt') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) sources(p, out)
    else if (/\.(ts|mjs|sql|vue)$/.test(name)) out.push(p)
  }
  return out
}

describe('no comment claims safety by omission from a FORCE phase', () => {
  const files = SCANNED.flatMap((d) => sources(resolve(ROOT, d)))

  it('scans a meaningful number of files (guards against the walker matching nothing)', () => {
    expect(files.length).toBeGreaterThan(200)
  })

  it('finds no unrefuted protection-by-omission claim', () => {
    const offenders: string[] = []
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (!CLAIM.test(line)) return
        const context = lines.slice(Math.max(0, i - 2), i + 3).join(' ')
        if (REFUTATION.test(context)) return
        if (/\bis in the\b/i.test(line)) return
        offenders.push(`${relative(ROOT, file)}:${i + 1}  ${line.trim().slice(0, 120)}`)
      })
    }
    expect(
      offenders,
      'A comment claims a table is safe because it is omitted from a FORCE phase. ' +
        'FORCE binds the OWNER; a non-owner is bound by ENABLE alone, so omission protects nothing. ' +
        'Say that the table is in RLS_BOOTSTRAP_TABLES and DISABLEd at the role switch, or fix the code.',
    ).toEqual([])
  })
})
