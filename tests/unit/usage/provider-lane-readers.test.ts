// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import {
  PROVIDER_LANE_READERS,
  describeMismatch,
  type LaneReader,
  nextMonthStart,
} from '../../../server/usage/provider-lane-readers'
import { RETIREMENT_LOCK_ORDER, firstDifference, planProbes } from '../../../server/workers/archive-provider-lane'
import { canon, cellOf, dayTotals, mixTotals, monthDays } from '../../../server/usage/provider-lane-probes'

const ROOT = join(__dirname, '..', '..', '..')
const LANE = /\b(provider_usage_fact|v_provider_usage_fact_current|v_complete_usage|v_resolved_usage|v_resolved_usage_current|v_usage_month_floor)\b/
const SCANNED = ['server', 'shared', 'app', 'scripts']
const TABLE_FILE = 'server/usage/provider-lane-readers.ts'
const PROBE_FILE = 'server/usage/provider-lane-probes.ts'

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (name === 'node_modules' || name === '.nuxt' || name === '.output') continue
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|mts|mjs|vue)$/.test(p) && !p.endsWith('.gen.ts')) out.push(p)
  }
  return out
}

const rel = (p: string) => relative(ROOT, p).split('\\').join('/')

const texts: Record<string, string> = Object.fromEntries(
  SCANNED.flatMap((d) => walk(join(ROOT, d))).map((p) => [rel(p), readFileSync(p, 'utf8')]),
)

const exemptModules = new Set(
  PROVIDER_LANE_READERS.filter((r) => r.proof === 'exempt').flatMap((r) => [...r.files]),
)

const namingTheLane = Object.keys(texts)
  .filter((f) => f !== TABLE_FILE && f !== PROBE_FILE && LANE.test(texts[f]!))
  .sort()

const listed = new Set(PROVIDER_LANE_READERS.flatMap((r) => r.files))
const consumers = new Set(PROVIDER_LANE_READERS.flatMap((r) => r.consumers ?? []))

function unlistedIn(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([name, text]) => LANE.test(text) && !listed.has(name))
    .map(([name]) => name)
}

interface Chunk {
  name: string
  exported: boolean
  text: string
}

function chunksOf(text: string): Chunk[] {
  return text
    .split(/\n(?=(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|class|let)\s)/)
    .flatMap((c) => {
      const m = c.match(/^(export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|class|let)\s+([A-Za-z0-9_$]+)/)
      return m ? [{ name: m[2]!, exported: Boolean(m[1]), text: c }] : []
    })
}

// why(invariant): a helper reads the lane when its own text names the lane or it calls another declaration in the same module that does, so a wrapper around a lane reader is itself a lane reader.
function laneHelpers(allTexts: Record<string, string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const [file, text] of Object.entries(allTexts)) {
    if (!LANE.test(text) || exemptModules.has(file) || file === TABLE_FILE || file === PROBE_FILE) continue
    const cs = chunksOf(text)
    const reading = new Set(cs.filter((c) => LANE.test(c.text)).map((c) => c.name))
    for (let pass = 0; pass < 5; pass++) {
      for (const c of cs) {
        const body = c.text.replace(/^[^\n]*\n/, '')
        if (!reading.has(c.name) && [...reading].some((n) => new RegExp(`\\b${n}\\b`).test(body))) reading.add(c.name)
      }
    }
    out.set(file, new Set(cs.filter((c) => c.exported && reading.has(c.name)).map((c) => c.name)))
  }
  return out
}

function resolveSpec(from: string, spec: string, known: Set<string>): string | null {
  if (!spec.startsWith('.')) return null
  const base = posix.normalize(posix.join(posix.dirname(from), spec))
  return [`${base}.ts`, `${base}/index.ts`, `${base}.mjs`, `${base}.vue`].find((c) => known.has(c)) ?? null
}

// why(invariant): the guard follows the import, not the table name: a file that imports a function which reads the lane is a consumer of the lane even though it never names a table.
function indirectConsumers(allTexts: Record<string, string>): { file: string; via: string }[] {
  const helpers = laneHelpers(allTexts)
  const known = new Set(Object.keys(allTexts))
  const hits: { file: string; via: string }[] = []
  for (const [file, text] of Object.entries(allTexts)) {
    if (helpers.has(file) || exemptModules.has(file) || file === PROBE_FILE || file === TABLE_FILE) continue
    for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+'([^']+)'/g)) {
      const target = resolveSpec(file, m[2]!, known)
      const names = target ? helpers.get(target) : undefined
      if (!names) continue
      const used = m[1]!
        .split(',')
        .map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!)
        .filter((n) => names.has(n))
      if (used.length > 0) hits.push({ file, via: `${target}:${used.join('+')}` })
    }
  }
  return hits
}

function uncoveredHelpers(r: LaneReader, helpers: Map<string, Set<string>>): string[] {
  const source = (r.probes ?? []).map((p) => p.toString()).join('\n')
  return r.files
    .flatMap((f) => [...(helpers.get(f) ?? [])])
    .filter((name) => !new RegExp(`\\b${name}\\b`).test(source) && !(name in (r.unprobed ?? {})))
}

const allowed = new Set([...listed, ...consumers])

describe('every reader of the provider lane is listed with its floor path', () => {
  it('flags a file that reads the lane and one that reads the view (negative control)', () => {
    expect(LANE.test('SELECT 1 FROM provider_usage_fact')).toBe(true)
    expect(LANE.test('FROM v_provider_usage_fact_current f')).toBe(true)
    expect(LANE.test('FROM provider_usage_archive_state')).toBe(false)
    expect(LANE.test('FROM v_resolved_usage_current u')).toBe(true)
    expect(LANE.test('FROM v_complete_usage cu')).toBe(true)
  })

  it('fails on an unlisted file that reads a view the lane feeds (fixture)', () => {
    const fixture = {
      'server/fixture/new-model-report.ts': 'const q = sql`SELECT model, SUM(cost_usd) FROM v_resolved_usage GROUP BY model`',
      'server/fixture/unrelated.ts': 'const q = sql`SELECT 1 FROM teammate`',
    }
    expect(unlistedIn(fixture)).toEqual(['server/fixture/new-model-report.ts'])
    expect(unlistedIn({ 'server/usage/complete-spend.ts': fixture['server/fixture/new-model-report.ts'] })).toEqual([])
  })

  it('fails on a file that reads the lane only by calling a helper (negative control)', () => {
    const fixture = {
      ...texts,
      'server/fixture/indirect-report.ts': [
        "import { completeProjectSpend } from '../usage/complete-spend'",
        'export const total = (db) => completeProjectSpend(db, window)',
      ].join('\n'),
      'server/fixture/aliased-report.ts': [
        "import { completeTeammateModelMix as mix } from '../usage/complete-spend'",
        'export const total = (db) => mix(db)',
      ].join('\n'),
      'server/fixture/constant-only.ts': [
        "import { PROJECT_AXIS_ROW_CAP } from '../usage/complete-spend'",
        'export const cap = PROJECT_AXIS_ROW_CAP',
      ].join('\n'),
    }
    const hits = indirectConsumers(fixture)
      .map((h) => h.file)
      .filter((f) => f.startsWith('server/fixture/'))
    expect(hits).toEqual(['server/fixture/indirect-report.ts', 'server/fixture/aliased-report.ts'])
    expect(hits.filter((f) => !allowed.has(f))).toEqual(hits)
  })

  it('finds the files that name the lane (the scan is live)', () => {
    expect(namingTheLane.length).toBeGreaterThanOrEqual(5)
    expect(indirectConsumers(texts).length).toBeGreaterThanOrEqual(20)
    expect(laneHelpers(texts).get('server/usage/complete-spend.ts')?.has('completeProjectSpend')).toBe(true)
  })

  it('no file names the lane without being in the table', () => {
    expect(
      namingTheLane.filter((f) => !listed.has(f)),
      'add the file to a reader in server/usage/provider-lane-readers.ts with its floor path (or its clamp), so a month is only retired when this reader is proven equal',
    ).toEqual([])
  })

  it('no file imports a lane-reading helper without being in the table', () => {
    expect(
      indirectConsumers(texts)
        .filter((h) => !allowed.has(h.file))
        .map((h) => `${h.file} <- ${h.via}`),
      'list the file under the reader that owns the helper (consumers), so its output is one the probes call',
    ).toEqual([])
  })

  it('the table has no stale file or consumer', () => {
    expect([...listed].filter((f) => !namingTheLane.includes(f))).toEqual([])
    const real = new Set(indirectConsumers(texts).map((h) => h.file))
    expect([...consumers].filter((f) => !real.has(f))).toEqual([])
  })

  it('reader ids are unique', () => {
    const ids = PROVIDER_LANE_READERS.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('a reader is probed exactly when it names its probes, and every other kind says why it needs none', () => {
    for (const r of PROVIDER_LANE_READERS) {
      if (r.proof === 'probed') {
        expect(r.probes?.length ?? 0, r.id).toBeGreaterThan(0)
        expect(r.floorProbe, r.id).toBeUndefined()
      } else if (r.proof === 'stops-at-floor') {
        expect(r.floorProbe, `${r.id} proves its below-floor answer`).toBeDefined()
        expect(r.probes, r.id).toBeUndefined()
      } else {
        expect(r.probes, r.id).toBeUndefined()
        expect(r.floorProbe, r.id).toBeUndefined()
      }
      if (r.proof !== 'probed') expect((r.why ?? '').length, `${r.id} must say why`).toBeGreaterThan(10)
      expect(r.floorPath.length, r.id).toBeGreaterThan(3)
      expect(r.grain.length, r.id).toBeGreaterThan(3)
    }
  })

  it('every exported helper that reads the lane is called by a probe of its entry, or named with the reason it is not', () => {
    const helpers = laneHelpers(texts)
    for (const r of PROVIDER_LANE_READERS.filter((x) => x.proof === 'probed')) {
      expect(uncoveredHelpers(r, helpers), r.id).toEqual([])
      const owned = r.files.flatMap((f) => [...(helpers.get(f) ?? [])])
      for (const [name, why] of Object.entries(r.unprobed ?? {})) {
        expect(owned.includes(name), `${r.id}: unprobed ${name} is not an exported lane-reading helper of its files`).toBe(true)
        expect(why.length, `${r.id}: unprobed ${name} says why`).toBeGreaterThan(15)
      }
    }
  })

  it('a probed entry whose probes skip a lane-reading helper is caught (negative control)', () => {
    const helpers = laneHelpers(texts)
    const entry = PROVIDER_LANE_READERS.find((r) => r.id === 'model-grain-live-readers')!
    const bare = { ...entry, probes: [], unprobed: {} }
    expect(uncoveredHelpers(bare, helpers)).toContain('completeProjectPeople')
    const probeOnlyUnits = { ...entry, probes: entry.probes!.slice(2), unprobed: {} }
    expect(uncoveredHelpers(probeOnlyUnits, helpers)).toContain('completeProjectSpend')
  })

  it('every clamp the table names is really in the code it names', () => {
    for (const r of PROVIDER_LANE_READERS) {
      if (r.proof === 'clamped-writer') expect(r.clamp, `${r.id} names its clamp`).toBeDefined()
      for (const file of r.clamp?.files ?? []) {
        const text = readFileSync(join(ROOT, file), 'utf8')
        for (const marker of r.clamp!.markers) {
          expect(text.includes(marker), `${r.id}: ${file} should contain ${marker}`).toBe(true)
        }
      }
    }
  })

  it('the table has no hand-written comparison: a probe calls the real exported reader', () => {
    const table = readFileSync(join(ROOT, TABLE_FILE), 'utf8')
    expect(table).not.toMatch(/\bcompare\s*:/)
    expect(table).not.toMatch(/\bsql`/)
    const probes = readFileSync(join(ROOT, PROBE_FILE), 'utf8')
    for (const reader of ['teammateWindowDaily', 'completeProjectModelMix', 'unitUsageByUnit', 'billedByUnit', 'usageMonthFloor', 'fetchBilledAxis', 'fetchTierExposure']) {
      expect(probes, `a probe calls ${reader}`).toContain(`${reader}(`)
    }
  })
})

describe('the archiver proves through the table and takes locks in the writers order', () => {
  it('runs the probes the table names, each distinct probe once', () => {
    const plan = planProbes(PROVIDER_LANE_READERS)
    const probes = plan.map((p) => p.probe)
    expect(new Set(probes).size).toBe(probes.length)
    const shared = plan.find((p) => p.readers.length > 1)
    expect(shared?.readers.map((r) => r.id)).toContain('total-only-view-consumers')
    expect(plan.filter((p) => p.floor).length).toBe(PROVIDER_LANE_READERS.filter((r) => r.proof === 'stops-at-floor').length)
  })

  it('a reader whose only probe is dropped is no longer in the plan (negative control)', () => {
    const trimmed = PROVIDER_LANE_READERS.map((r) => (r.id === 'month-floor' ? { ...r, probes: [] } : r))
    const ids = planProbes(trimmed).flatMap((p) => p.readers.map((r) => r.id))
    expect(ids).not.toContain('month-floor')
    expect(planProbes(PROVIDER_LANE_READERS).flatMap((p) => p.readers.map((r) => r.id))).toContain('month-floor')
  })

  it('holds every table a probe reads that a writer can change, including price and the preview switch', () => {
    expect(RETIREMENT_LOCK_ORDER).toEqual(expect.arrayContaining(['m365_price', 'preview_feature_setting', 'actual_spend', 'billed_unit_daily']))
  })

  it('takes each queue before the table it feeds and each source before its queue', () => {
    const at = (t: string) => RETIREMENT_LOCK_ORDER.indexOf(t)
    const before: [string, string][] = [
      ['actual_spend', 'billed_unit_dirty'],
      ['copilot_pool_bill', 'billed_unit_dirty'],
      ['copilot_overage_allocation', 'billed_unit_dirty'],
      ['m365_funding_month', 'billed_unit_dirty'],
      ['unaccounted_usage', 'usage_rollup_refresh'],
      ['usage_rollup_daily', 'usage_rollup_refresh'],
      ['usage_rollup_daily', 'usage_unit_dirty'],
      ['usage_unit_dirty', 'usage_unit_daily'],
      ['usage_unit_daily', 'usage_unit_placement'],
      ['usage_unit_daily', 'billed_unit_dirty'],
      ['billed_unit_dirty', 'billed_unit_daily'],
    ]
    for (const [a, b] of before) {
      expect(at(a), `${a} is locked`).toBeGreaterThanOrEqual(0)
      expect(at(a), `${a} before ${b}`).toBeLessThan(at(b))
    }
  })

  it('has no table twice', () => {
    expect(new Set(RETIREMENT_LOCK_ORDER).size).toBe(RETIREMENT_LOCK_ORDER.length)
  })
})

describe('the probe cells', () => {
  it('totals a real reader row: project and teammate mix rows carry cost_usd as text, driver rows carry usd', () => {
    expect(mixTotals([{ key: 'a', label: 'A', cost_usd: '12.50', tokens: 100, gap_reason: null }, { key: 'b', label: 'B', cost_usd: '0.25', tokens: 5, gap_reason: null }])).toEqual({ usd: 12.75, tokens: 105 })
    expect(mixTotals([{ key: 'a', label: 'A', usd: 3, sharePct: 1 }])).toEqual({ usd: 3, tokens: 0 })
    expect(mixTotals([])).toEqual({ usd: 0, tokens: 0 })
  })

  it('compares figures exactly: a difference of one micro-dollar is a different digest', () => {
    const a = cellOf('u', '2025-06-10', 'c', { usd: 1.000001 }, 1.000001)
    const b = cellOf('u', '2025-06-10', 'c', { usd: 1.000002 }, 1.000002)
    expect(a.digest).not.toBe(b.digest)
    expect(cellOf('u', 'd', 'c', { usd: 1.5, n: 2 }).digest).toBe(cellOf('u', 'd', 'c', { n: 2, usd: 1.5 }).digest)
  })

  it('writes maps and bigints in a stable form', () => {
    expect(canon(new Map([['b', 1], ['a', 2]]))).toBe('[["a",2],["b",1]]')
    expect(canon({ n: 10n })).toBe('{"n":"10"}')
  })

  it('walks every day of the month', () => {
    expect(monthDays('2025-06-01')).toHaveLength(30)
    expect(monthDays('2025-02-01')).toHaveLength(28)
    expect(monthDays('2025-12-01')[30]).toBe('2025-12-31')
  })
})

describe('the mismatch sentence', () => {
  it('names the reader, the unit, the day and the exact amount', () => {
    const text = describeMismatch({
      reader: 'usage-rollup',
      label: 'the usage rollup',
      unit: 'Platform',
      day: '2025-06-10',
      usd: '-3.25',
      tokens: '0',
      cells: 2,
    })
    expect(text).toContain('the usage rollup')
    expect(text).toContain('Platform')
    expect(text).toContain('2025-06-10')
    expect(text).toContain('$3.25')
    expect(text).toContain('2 cells')
  })

  it('does not round a sub-cent difference away', () => {
    const text = describeMismatch({ reader: 'x', label: 'x', unit: 'u', day: '2025-06-10', usd: '0.004', tokens: '0', cells: 1 })
    expect(text).toContain('$0.004')
  })

  it('lists the first differing cells with their before and after figures', () => {
    const text = describeMismatch({
      reader: 'x', label: 'x', unit: 'u', day: '2025-06-10', usd: '9', tokens: '0', cells: 2,
      first: ['t1|2025-06-01|window-daily|live: 9 {} -> 0 {}', 't1|2025-06-10|window-daily|live|day: 9 {} -> absent'],
    })
    expect(text).toContain('First cells: t1|2025-06-01|window-daily|live: 9 {} -> 0 {}; t1|2025-06-10')
  })

  it('says so when the amount is the same and the result is not', () => {
    const text = describeMismatch({ reader: 'x', label: 'x', unit: 'u', day: '2025-06-10', usd: '0', tokens: '0', cells: 1 })
    expect(text).toContain('a different result')
  })
})

describe('the first differing cells in a refusal', () => {
  it('shows a Map-valued cell by its contents, so two different project-day cells never print alike', () => {
    const before = { keys: [], cells: [cellOf('u', '2025-06-10', 'project-daily', new Map([['p1', 1]]), 1)] }
    const after = { keys: [], cells: [cellOf('u', '2025-06-10', 'project-daily', new Map([['p1', 2]]), 2)] }
    const diff = firstDifference(PROVIDER_LANE_READERS[0]!, before, after)
    expect(diff!.first![0]).toContain('[["p1",1]]')
    expect(diff!.first![0]).toContain('[["p1",2]]')
  })

  it('marks a cut with an ellipsis', () => {
    const big = { keys: [], cells: [cellOf('u', 'd', 'c', { text: 'x'.repeat(300) }, 1)] }
    const diff = firstDifference(PROVIDER_LANE_READERS[0]!, big, { keys: [], cells: [] })
    expect(diff!.first![0]).toContain('…')
  })
})

describe('the identity of a probe cell', () => {
  it('refuses two cells with the same unit, day and name instead of letting one stand in for the other', () => {
    const twice = { keys: [], cells: [cellOf('u', '2025-06-01', 'unit-usage|day', { n: 1 }, 1), cellOf('u', '2025-06-01', 'unit-usage|day', { n: 2 }, 2)] }
    expect(() => firstDifference(PROVIDER_LANE_READERS[0]!, twice, twice)).toThrow(/share the identity/)
  })

  it('a first-day cell and the month cell of the same date differ when the grain is in the name', () => {
    const both = { keys: [], cells: [cellOf('u', '2025-06-01', 'unit-usage|day', { n: 1 }, 1), cellOf('u', '2025-06-01', 'unit-usage|month', { n: 5 }, 5)] }
    const moved = { keys: [], cells: [cellOf('u', '2025-06-01', 'unit-usage|day', { n: 2 }, 2), cellOf('u', '2025-06-01', 'unit-usage|month', { n: 5 }, 5)] }
    expect(firstDifference(PROVIDER_LANE_READERS[0]!, both, moved)!.first![0]).toContain('unit-usage|day')
  })
})

describe('a model series is compared by the money of each day', () => {
  it('moving spend between models on a day changes nothing, moving it between days does', () => {
    const a = dayTotals([{ day: '2025-06-01', cost_usd: '3' }, { day: '2025-06-01', cost_usd: '1' }])
    const b = dayTotals([{ day: '2025-06-01', cost_usd: '2' }, { day: '2025-06-01', cost_usd: '2' }])
    expect(canon(a)).toBe(canon(b))
    expect(canon(dayTotals([{ day: '2025-06-02', cost_usd: '4' }]))).not.toBe(canon(a))
  })
})

describe('nextMonthStart', () => {
  it('rolls the year', () => {
    expect(nextMonthStart('2025-12-01')).toBe('2026-01-01')
    expect(nextMonthStart('2025-06-01')).toBe('2025-07-01')
  })
})
