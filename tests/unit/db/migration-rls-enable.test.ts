// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { RLS_CUTOVER_SWEEP_VERSION } from '../../../scripts/rls-roles'

// why(rls): a non-owner is bound by ENABLE alone, so a migration that ENABLEs RLS without FORCE makes the binding gate refuse every cut-over install at startup (issue 861); only a cutover sweep run can undo it, and that sweep re-runs only after a version bump.
const SWEPT_THROUGH = { sweepVersion: 2, migration: '0220_resolved_usage_fast_path.sql' }

// why(rls): a rollout phase (docs/design/rls-enforcement.md §7) ENABLEs and FORCEs together; name the file and the phase here.
const PHASE_MIGRATIONS: Record<string, string> = {}

const MIGRATIONS = resolve(__dirname, '../../../drizzle/migrations')

// why(rls): joins concatenated string literals, so `'ENABLE ' || 'ROW LEVEL SECURITY'` reads as one clause.
function scannableSql(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'\s*\|\|\s*'/g, '')
}

const ENABLES = /\bENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i

// why(rls): any RLS clause that is not DISABLE or NO FORCE counts, so a dynamic `%s ROW LEVEL SECURITY` cannot slip past.
function rlsSwitches(sql: string): string[] {
  const found: string[] = []
  for (const m of sql.matchAll(/(\S+)\s+(\S+)\s+ROW\s+LEVEL\s+SECURITY\b/gi)) {
    const verb = m[2]!.replace(/^['"(]+/, '').toUpperCase()
    if (verb === 'DISABLE') continue
    if (verb === 'FORCE' && m[1]!.replace(/^['"(]+/, '').toUpperCase() === 'NO') continue
    found.push(m[0].replace(/\s+/g, ' '))
  }
  return found
}

// why(rls): replays each table's RLS statements in order, so a later NO FORCE or a FORCE on another table cannot cover an ENABLE; dynamic names cannot be checked at all.
function unforcedInPhase(sql: string): string[] {
  const state = new Map<string, { enabled: boolean; forced: boolean }>()
  let literalSwitches = 0
  const op = /ALTER\s+TABLE\s+(?:ONLY\s+)?("?[\w.]+"?)\s+(NO\s+FORCE|FORCE|ENABLE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY/gi
  for (const m of sql.matchAll(op)) {
    const table = m[1]!.replace(/"/g, '').toLowerCase()
    const verb = m[2]!.toUpperCase().replace(/\s+/g, ' ')
    const now = state.get(table) ?? { enabled: false, forced: false }
    if (verb === 'ENABLE') now.enabled = true
    if (verb === 'DISABLE') now.enabled = false
    if (verb === 'FORCE') now.forced = true
    if (verb === 'NO FORCE') now.forced = false
    if (verb === 'ENABLE' || verb === 'FORCE') literalSwitches++
    state.set(table, now)
  }
  const loose = [...state].filter(([, p]) => p.enabled && !p.forced).map(([t]) => t)
  if (rlsSwitches(sql).length !== literalSwitches) loose.push('(an RLS clause whose table is not written literally)')
  return loose
}

function gated(file: string): boolean {
  return number(file) >= number(SWEPT_THROUGH.migration) && file !== SWEPT_THROUGH.migration
}

const files = readdirSync(MIGRATIONS)
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort()

function number(file: string): number {
  return Number(file.slice(0, 4))
}

describe('a new migration does not switch row-level security on by itself', () => {
  it('finds the shipped ENABLEs the v2 sweep covers (the scan is live)', () => {
    const before = files.filter((f) => !gated(f))
    const enabling = before.filter((f) => ENABLES.test(scannableSql(readFileSync(resolve(MIGRATIONS, f), 'utf8'))))
    expect(files.length).toBeGreaterThan(200)
    expect(enabling, 'the shipped migrations the v2 sweep covers include ENABLEs').toContain('0213_reporting_lines.sql')
    expect(enabling).toContain('0202_m365_per_person.sql')
  })

  it('moves its baseline only together with the cutover sweep version', () => {
    expect(
      RLS_CUTOVER_SWEEP_VERSION,
      'the baseline below is the last migration the current sweep version was written against: raise both together',
    ).toBe(SWEPT_THROUGH.sweepVersion)
  })

  it('finds no ENABLE ROW LEVEL SECURITY after the baseline unless a rollout phase FORCEs it too', () => {
    const offenders: string[] = []
    for (const file of files.filter(gated)) {
      const sql = scannableSql(readFileSync(resolve(MIGRATIONS, file), 'utf8'))
      const switches = rlsSwitches(sql)
      if (switches.length === 0) continue
      if (PHASE_MIGRATIONS[file] && unforcedInPhase(sql).length === 0) continue
      offenders.push(`${file}: ${switches.join('; ')}`)
    }
    expect(
      offenders,
      'Leave row-level security OFF on a new table: write its policies, but do not ENABLE it. ' +
        'An installation that runs the app as its own database role (useAppRoleAtRuntime) is bound by ENABLE alone, ' +
        'so its next startup is refused (drizzle/assert-runtime-rls-safe.ts). A table is switched on by its rollout phase ' +
        '(ENABLE and FORCE together, listed in PHASE_MIGRATIONS above with the phase). If a bare ENABLE is truly needed, ' +
        'bump RLS_CUTOVER_SWEEP_VERSION in scripts/rls-roles.ts and raise SWEPT_THROUGH with it, so the sweep re-runs.',
    ).toEqual([])
  })

  it('does not accept a phase entry that leaves any table it ENABLEs un-FORCEd', () => {
    for (const [file, phase] of Object.entries(PHASE_MIGRATIONS)) {
      const sql = scannableSql(readFileSync(resolve(MIGRATIONS, file), 'utf8'))
      expect(unforcedInPhase(sql), `${file} is listed as ${phase}`).toEqual([])
    }
  })

  it('flags literal, dynamic and half-forced ENABLEs (negative control)', () => {
    expect(rlsSwitches("EXECUTE format('ALTER TABLE %I %s ROW LEVEL SECURITY', t, 'ENABLE')")).toHaveLength(1)
    expect(rlsSwitches('ALTER TABLE a ENABLE ROW LEVEL SECURITY')).toHaveLength(1)
    expect(rlsSwitches('ALTER TABLE a NO FORCE ROW LEVEL SECURITY; ALTER TABLE a DISABLE ROW LEVEL SECURITY')).toEqual([])
    expect(
      unforcedInPhase('ALTER TABLE a ENABLE ROW LEVEL SECURITY; ALTER TABLE b FORCE ROW LEVEL SECURITY'),
      'a FORCE on another table does not cover this one',
    ).toEqual(['a'])
    expect(unforcedInPhase('ALTER TABLE a ENABLE ROW LEVEL SECURITY; ALTER TABLE a FORCE ROW LEVEL SECURITY')).toEqual([])
    expect(
      unforcedInPhase(
        'ALTER TABLE a ENABLE ROW LEVEL SECURITY; ALTER TABLE a FORCE ROW LEVEL SECURITY; ALTER TABLE a NO FORCE ROW LEVEL SECURITY',
      ),
      'a later NO FORCE leaves the table enabled and unforced',
    ).toEqual(['a'])
    expect(
      rlsSwitches(scannableSql("EXECUTE format('ALTER TABLE %I ENABLE ' || 'ROW LEVEL SECURITY', t)")),
      'concatenated literals are joined before scanning',
    ).toHaveLength(1)
    expect(rlsSwitches("EXECUTE format('ALTER TABLE %I %s', t, 'ENABLE ROW LEVEL SECURITY')")).toHaveLength(1)
    expect(rlsSwitches("EXECUTE format('ALTER TABLE %I %s', t, 'DISABLE ROW LEVEL SECURITY')")).toEqual([])
    expect(unforcedInPhase("EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t)")).not.toEqual([])
    expect(
      unforcedInPhase(
        "ALTER TABLE a ENABLE ROW LEVEL SECURITY; ALTER TABLE a FORCE ROW LEVEL SECURITY; EXECUTE format('ALTER TABLE %I %s ROW LEVEL SECURITY', t, 'ENABLE')",
      ),
    ).not.toEqual([])
    expect(gated('0220_parallel_branch.sql'), 'a second 0220 file is new').toBe(true)
    expect(gated(SWEPT_THROUGH.migration)).toBe(false)
  })
})
