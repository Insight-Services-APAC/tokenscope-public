// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUDGET_LABEL, BUDGET_LABEL_PLURAL } from '#shared/reports/vocabulary'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const REPORTING_DIR = join(ROOT, 'app', 'components', 'reporting')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (full.endsWith('.vue') || full.endsWith('.ts')) out.push(full)
  }
  return out
}

const files = walk(REPORTING_DIR)
const read = (p: string) => readFileSync(p, 'utf8')
const rel = (p: string) => relative(ROOT, p)

const AXIS_LABEL_SITES = [
  'app/components/reporting/across/TopDriversCard.vue',
  'app/components/reporting/ScopeRegionalView.vue',
  'app/components/reporting/finance/FinanceDrill.vue',
]
const CC_HERO = 'app/components/reporting/cost-centre/CcDrill.vue'
const TAG_DIALOG = 'app/components/home/TagSessionDialog.vue'

describe('no reporting component hardcodes the axis label', () => {
  it('scans the actual reporting component tree (sanity — files are present)', () => {
    expect(files.length).toBeGreaterThan(20)
    expect(files.map(rel)).toContain('app/components/reporting/DriversTable.vue')
  })

  it('no axis option in app/components/reporting/** carries a literal label', () => {
    for (const f of files) {
      const src = read(f)
      const literals = [...src.matchAll(/value:\s*'project',\s*label:\s*(['"])(.+?)\1/g)].map(
        (m) => m[2],
      )
      expect(literals, `${rel(f)} hardcodes the axis label — use BUDGET_LABEL`).toEqual([])
    }
  })

  it.each(AXIS_LABEL_SITES)('%s renders the axis label from the shared constant', (file) => {
    const src = read(join(ROOT, file))
    expect(src, `${file} must import BUDGET_LABEL`).toMatch(
      /import \{[^}]*\bBUDGET_LABEL\b[^}]*\} from '#shared\/reports\/vocabulary'/,
    )
    expect(src, `${file} must USE it as the project axis label`).toMatch(
      /value:\s*'project',\s*label:\s*BUDGET_LABEL/,
    )
  })

  it('the cost-centre hero heads its list with the same constant, pluralised', () => {
    const src = read(join(ROOT, CC_HERO))
    expect(src).toMatch(
      /import \{[^}]*\bBUDGET_LABEL_PLURAL\b[^}]*\} from '#shared\/reports\/vocabulary'/,
    )
    expect(src).toContain('{{ BUDGET_LABEL_PLURAL }}')
  })

  it('the tag dialog reads the SAME constant it was already right about', () => {
    const src = read(join(ROOT, TAG_DIALOG))
    expect(src).toMatch(
      /import \{[^}]*\bBUDGET_LABEL\b[^}]*\} from '#shared\/reports\/vocabulary'/,
    )
    expect(src).toContain('{{ BUDGET_LABEL }}')
  })
})

describe('the axis KEY does not move — this is a display change', () => {
  it.each([...AXIS_LABEL_SITES])('%s still keys the axis as `project`', (file) => {
    expect(read(join(ROOT, file))).toMatch(/value:\s*'project'/)
  })

  it('the plural is DERIVED from the singular, so the two can never disagree', () => {
    expect(BUDGET_LABEL_PLURAL).toBe(`${BUDGET_LABEL}s`)
  })
})

describe('no moustache inside a static attribute', () => {
  it('every interpolated attribute is bound with : or v-bind', async () => {
    const { readFileSync } = await import('node:fs')
    const { globSync } = await import('node:fs')
    const files = globSync('app/**/*.vue')
    const offenders: string[] = []
    for (const f of files) {
      readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/(?<![:\w-])\b[a-z][a-z0-9-]*="[^"]*\{\{[^"]*\}\}[^"]*"/.test(line)) {
            offenders.push(`${f}:${i + 1} ${line.trim().slice(0, 90)}`)
          }
        })
    }
    expect(offenders).toEqual([])
  })
})
