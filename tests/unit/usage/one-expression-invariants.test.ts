import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8')

const AB = read('server/usage/ab-decomposition.ts')
const PROBE = read('server/usage/unhomed-causes.ts')
const HOLDING_MODULE = 'shared/placement/holding-nodes.ts'

function code(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]

    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < src.length) {
        out += src[i]
        if (src[i] === '\\') {
          if (i + 1 < src.length) out += src[i + 1]
          i += 2
          continue
        }
        if (src[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      continue
    }

    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2)
      i = end === -1 ? src.length : end + 2
      continue
    }
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4)
      i = end === -1 ? src.length : end + 3
      continue
    }
    if (src.startsWith('//', i)) {
      const end = src.indexOf('\n', i + 2)
      i = end === -1 ? src.length : end
      continue
    }

    out += ch
    i += 1
  }
  return out
}

function sourceFiles(roots: string[]): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const p = join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (/\.(ts|mts|vue)$/.test(entry.name)) out.push(relative(ROOT, p))
    }
  }
  for (const r of roots) walk(resolve(ROOT, r))
  return out.sort()
}

describe('code() — the comment stripper the other assertions rest on', () => {
  it('strips a trailing line comment, not just a whole-line one', () => {
    expect(code("const a = 1 // '__UNPLACED__'\n")).not.toContain('__UNPLACED__')
    expect(code("const a = 1 // x\n")).toContain('const a = 1')
  })

  it('strips block and HTML comments', () => {
    expect(code('a /* __UNPLACED__ */ b')).toBe('a  b')
    expect(code('a <!-- __UNPLACED__ --> b')).toBe('a  b')
  })

  it('removes comment content even when the delimiters abut into a new one', () => {
    const out = code('<!<!-- __UNPLACED__ -->-- tail')
    expect(out).not.toContain('__UNPLACED__')
    expect(out).toContain('tail')
    expect(out).toContain('<!--')
  })

  it('leaves quoted text alone, including a URL that contains //', () => {
    expect(code("const u = 'https://example.com/x'\n")).toContain('https://example.com/x')
    expect(code('const s = "a // b"')).toContain('a // b')
    expect(code('const t = `a /* b */ c`')).toContain('/* b */')
  })

  it('does not let an escaped quote end a string early', () => {
    expect(code("const s = 'it\\'s // not a comment'")).toContain('// not a comment')
  })

  it('preserves newlines so line-oriented assertions keep their shape', () => {
    expect(code('a // c\nb\n').split('\n').length).toBe(3)
  })

  it('tolerates an unterminated comment without looping', () => {
    expect(code('a /* unterminated')).toBe('a ')
    expect(code('a <!-- unterminated')).toBe('a ')
  })
})

describe('one expression per quantity', () => {
  it('defines chargeable §B and its unhomed slice exactly once, in one place', () => {
    const abCode = code(AB)
    expect(abCode).toContain('unhomedByMonthSql(startIso, endIso)')
    expect(abCode).not.toContain('FROM v_finance_chargeback_month')
    expect(abCode).not.toContain('copilot-unclassified')

    const defStart = PROBE.indexOf('export function unhomedByMonthSql')
    const def = PROBE.slice(defStart, PROBE.indexOf('\n}', defStart))
    expect(def).toContain('AND (tool <> ${COPILOT_UNCLASSIFIED_LANE} OR tool IS NULL)')
    expect(def).toContain('FROM v_finance_chargeback_month')
  })

  it('computes the split and its drill in ONE statement', () => {
    const fn = PROBE.slice(
      PROBE.indexOf('export async function computeUnhomedCauses'),
      PROBE.indexOf('async function loadPlacementConfig'),
    )
    expect(fn).not.toBe('')
    expect([...fn.matchAll(/db\.execute</g)]).toHaveLength(1)
    expect(fn).toContain('loadPlacementConfig(db)')
    expect(fn).toContain('loadEstateFirstMonth(db)')
    expect(fn).toContain('buildHistory(')

    for (const cte of ['people_ranked AS', 'unit_ranked AS', 'org_ranked AS', 'history AS']) {
      expect(fn, `drill CTE missing from the split statement: ${cte}`).toContain(cte)
    }
  })
})

describe('holding-node sentinels', () => {
  const ROOTS = ['server', 'shared', 'app', 'drizzle']
  const FILES = sourceFiles(ROOTS)

  const SENTINELS: [string, RegExp][] = [
    ['__unassigned__ (UNASSIGNED_REGION_CODE)', /__unassigned__/],
    ['__UNPLACED__ (UNPLACED_UNIT_CODE)', /__UNPLACED__/],
    ["'holding' (HOLDING_UNIT_TYPE)", /(['"`])holding\1/],
  ]

  it('discovers the whole first-party tree, not a list of files', () => {
    expect(FILES.length).toBeGreaterThan(200)
    for (const root of ROOTS) {
      expect(FILES.some((f) => f.startsWith(`${root}/`)), `walk reached no file under ${root}/`).toBe(true)
    }
    expect(FILES).toContain(HOLDING_MODULE)
    expect(FILES.some((f) => f.endsWith('.vue'))).toBe(true)
  })

  it('is the only place the sentinel literals appear in executable code', () => {
    const offenders: string[] = []
    for (const file of FILES) {
      if (file === HOLDING_MODULE) continue
      const src = code(read(file))
      for (const [name, re] of SENTINELS) {
        if (re.test(src)) offenders.push(`${file} carries ${name} instead of the shared constant`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('is imported by the sites that write, read and guard holding nodes', () => {
    const importers = FILES.filter(
      (f) => f !== HOLDING_MODULE && /placement\/holding-nodes/.test(code(read(f))),
    )
    expect(importers.length).toBeGreaterThan(10)
    for (const root of ['server', 'app']) {
      expect(importers.some((f) => f.startsWith(`${root}/`)), `no importer under ${root}/`).toBe(true)
    }
  })
})
