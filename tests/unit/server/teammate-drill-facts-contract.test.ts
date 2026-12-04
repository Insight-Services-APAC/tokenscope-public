// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

interface ScannedFile {
  path: string
  code: string
}

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full, exts))
    else if (exts.some((e) => full.endsWith(e))) out.push(full)
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function stripSqlComments(src: string): string {
  return src.replace(/^\s*--.*$/gm, '')
}

function scan(roots: readonly string[], exts: readonly string[]): ScannedFile[] {
  return roots
    .flatMap((r) => walk(join(ROOT, r), exts))
    .map((full) => ({
      path: relative(ROOT, full).split(sep).join('/'),
      code: stripSqlComments(stripComments(readFileSync(full, 'utf8'))),
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

const countOf = (code: string, re: RegExp): number => (code.match(re) ?? []).length

const TEAMMATE_NAME_RE = /\bt\.display_name\b/g
const SHARED_FACTS_RE = /\$\{TEAMMATE_DRILL_FACTS(?:_AGG)?\}/g
const HAND_ROLLED_FACT_RE = /\bt\.(?:is_active|provisional)\b/g

type Disposition =
  | 'shared-facts'
  /** Not a row producer — this IS the drill destination's own identity header. */
  | 'drill-target'
  /** Produces teammate-named rows that carry NO facts, and is therefore plain text ALWAYS. */
  | 'plain-text-only'

interface ProducerSpec {
  disposition: Disposition
  names: number
  facts: number
  handRolled?: number
  why: string
}

const SERVER_PRODUCERS: Record<string, ProducerSpec> = {
  'server/reporting/engine/drivers.ts': {
    disposition: 'shared-facts',
    names: 5,
    facts: 2,
    why: 'The §A teammate driver axis. Rows STAY (the axis foots to the scope KPI) and the DOOR closes via dims (from the page-row breakdown or the export read).',
  },
  'server/reporting/cost-centres.ts': {
    disposition: 'shared-facts',
    names: 5,
    facts: 2,
    why: "The cost-centre teammate axis. Same decomposition argument: the list foots to the unit's whole usage (loaded rows plus the more-people row), so the row stays and the name stops being a door.",
  },
  'server/reporting/project-depth.ts': {
    disposition: 'shared-facts',
    names: 1,
    facts: 1,
    why: 'The project reports depth. It goes further than the others — an unconfirmed identity is never NAMED here, it folds into the remainder, so the rows still foot.',
  },
  'server/reporting/project-chargeback.ts': {
    disposition: 'shared-facts',
    names: 4,
    facts: 1,
    why: "The project depth's chargeback lens. Its contributor rows go through the same splitProjectContribution as project-depth.ts, so an unconfirmed identity folds into the remainder and can_drill is the server's verdict.",
  },
  'server/reporting/regional.ts': {
    disposition: 'shared-facts',
    names: 1,
    facts: 1,
    why: 'fetchRegionalExceptions — the velocity signals strip (r5-H1). A top-N callout that foots to nothing, so the row stays and only the link closes.',
  },
  'server/reporting/engine/over-soft-cap.ts': {
    disposition: 'shared-facts',
    names: 2,
    facts: 1,
    handRolled: 1,
    why: "The cost-centre soft-cap card (r5-H1). The one permitted direct `t.is_active` is the roster POPULATION filter (WHERE t.is_active = TRUE), which is not a drill fact — the drill facts still come from the shared fragment beside it.",
  },
  'server/reporting/finance.ts': {
    disposition: 'shared-facts',
    names: 6,
    facts: 1,
    why: 'fetchOverageDrivers carries the shared facts (r5-H1). fetchAnthropicCharges names people too but FinanceDrill.vue renders that table as plain text — it has no DrillName and no target; if that ever becomes a link it must carry facts, and this count is what forces the conversation.',
  },
  'server/reporting/teammate.ts': {
    disposition: 'drill-target',
    names: 1,
    facts: 0,
    handRolled: 2,
    why: 'fetchTeammateIdentity is the DESTINATION page\'s own identity header, not a row in a list. It reads t.is_active / t.provisional directly and returns them as isActive / isProvisional for the endpoint\'s OWN 403 — there is no link to close here.',
  },
  'server/reporting/engine/billed-axis.ts': {
    disposition: 'plain-text-only',
    names: 5,
    facts: 0,
    why: 'The §B billed teammate axis emits NO dims at all, so every consumer reads teammate_active as undefined and renders plain text. Fail-CLOSED, and pinned here so a future dims addition cannot quietly open the door without carrying the facts.',
  },
}

const DRILL_CALL_RE = /teammateDrillTarget\s*\(/g
const DRILL_CONTRACT_MODULE = 'app/components/reporting/drill-contract.ts'
const TEAMMATE_URL_RE = /\/reporting\/teammate\//g

interface CallSiteSpec {
  factsFrom: 'row' | 'server-ruled'
  calls: number
  why: string
}

const CLIENT_CALL_SITES: Record<string, CallSiteSpec> = {
  'app/components/reporting/ScopeRegionalView.vue': {
    factsFrom: 'row',
    calls: 1,
    why: 'Regional drivers table — dims from engine/drivers.ts.',
  },
  'app/components/reporting/across/TopDriversCard.vue': {
    factsFrom: 'row',
    calls: 1,
    why: 'Whole-company drivers table — dims from engine/drivers.ts.',
  },
  'app/components/reporting/cost-centre/CcDrill.vue': {
    factsFrom: 'row',
    calls: 1,
    why: 'Cost-centre drivers table — dims from cost-centres.ts.',
  },
  'app/components/reporting/cost-centre/CcOverSoftCap.vue': {
    factsFrom: 'row',
    calls: 1,
    why: 'The soft-cap card (r5-H1). It used to hard-code isActive: true from the roster filter and ignore provisional entirely.',
  },
  'app/components/reporting/regional/RegionalSignals.vue': {
    factsFrom: 'row',
    calls: 1,
    why: 'The velocity signals strip (r5-H1). It used to read isActive only, so a provisional shadow rendered as a live link.',
  },
  'app/components/reporting/finance/FinanceDrill.vue': {
    factsFrom: 'row',
    calls: 1,
    why: 'Overage drivers — dims from finance.ts fetchOverageDrivers.',
  },
  'app/pages/projects/[code].vue': {
    factsFrom: 'server-ruled',
    calls: 1,
    why: 'The reports-depth contribution table. can_drill IS the server\'s whole admission verdict for the carried frame; the server also refuses to NAME a provisional row at all.',
  },
}

export function drillSubjectArgs(code: string): string[] {
  const out: string[] = []
  const re = /teammateDrillTarget\s*\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(code))) {
    const open = code.indexOf('{', m.index + m[0].length)
    if (open === -1) continue
    let depth = 0
    let end = -1
    for (let i = open; i < code.length; i++) {
      if (code[i] === '{') depth++
      else if (code[i] === '}') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    if (end !== -1) out.push(code.slice(open, end + 1))
  }
  return out
}

export function serverViolations(
  files: readonly ScannedFile[],
  map: Record<string, ProducerSpec>,
): string[] {
  const bad: string[] = []
  for (const f of files) {
    if (f.path.endsWith('teammate-drill-facts.ts')) continue
    const names = countOf(f.code, TEAMMATE_NAME_RE)
    const facts = countOf(f.code, SHARED_FACTS_RE)
    const handRolled = countOf(f.code, HAND_ROLLED_FACT_RE)
    const spec = map[f.path]

    if (names === 0 && facts === 0 && handRolled === 0) continue
    if (!spec) {
      bad.push(
        `${f.path}: UNENUMERATED teammate-name producer (names=${names}, facts=${facts}, handRolled=${handRolled}). ` +
          'Carry the drill facts via server/reporting/teammate-drill-facts.ts and add this file to SERVER_PRODUCERS.',
      )
      continue
    }
    if (names !== spec.names || facts !== spec.facts) {
      bad.push(
        `${f.path}: MARKER COUNT MOVED (names ${spec.names}→${names}, facts ${spec.facts}→${facts}). ` +
          'Reformat only? update the pinned counts. New teammate-naming query? give it the shared facts first.',
      )
    }
    if (handRolled !== (spec.handRolled ?? 0)) {
      bad.push(
        `${f.path}: HAND-ROLLED drill fact (t.is_active / t.provisional in SQL, ${handRolled} ≠ allowed ${spec.handRolled ?? 0}). ` +
          'Use TEAMMATE_DRILL_FACTS / TEAMMATE_DRILL_FACTS_AGG — a per-query column list is how this defect shipped three times.',
      )
    }
    if (spec.disposition === 'shared-facts' && facts === 0) {
      bad.push(`${f.path}: declared 'shared-facts' but interpolates neither fact fragment.`)
    }
  }
  for (const path of Object.keys(map)) {
    if (!files.some((f) => f.path === path)) {
      bad.push(`${path}: enumerated in SERVER_PRODUCERS but no longer scanned — stale entry, remove it.`)
    }
  }
  return bad
}

export function clientViolations(
  files: readonly ScannedFile[],
  map: Record<string, CallSiteSpec>,
): string[] {
  const bad: string[] = []
  for (const f of files) {
    if (f.path === DRILL_CONTRACT_MODULE) continue
    const calls = countOf(f.code, DRILL_CALL_RE)
    const urls = countOf(f.code, TEAMMATE_URL_RE)
    if (urls > 0) {
      bad.push(
        `${f.path}: builds a /reporting/teammate/ URL directly. ONE module owns that route ` +
          `(${DRILL_CONTRACT_MODULE}); a hand-built link bypasses the whole admission rule.`,
      )
    }
    if (calls === 0) continue
    const spec = map[f.path]
    if (!spec) {
      bad.push(
        `${f.path}: UNENUMERATED teammate-name renderer (${calls} teammateDrillTarget call(s)). ` +
          'Pass the server-carried isActive + isProvisional and add this file to CLIENT_CALL_SITES.',
      )
      continue
    }
    if (calls !== spec.calls) {
      bad.push(`${f.path}: call count moved (${spec.calls}→${calls}) — declare the new call site.`)
    }
    for (const arg of drillSubjectArgs(f.code)) {
      if (!/\bisProvisional\s*:/.test(arg)) {
        bad.push(`${f.path}: a teammateDrillTarget subject omits isProvisional — it fails OPEN.`)
      }
      if (!/\bisActive\s*:/.test(arg)) {
        bad.push(`${f.path}: a teammateDrillTarget subject omits isActive.`)
      }
      if (spec.factsFrom === 'row') {
        for (const fact of ['isActive', 'isProvisional'] as const) {
          if (new RegExp(`\\b${fact}\\s*:\\s*(?:true|false)\\s*[,}]`).test(arg)) {
            bad.push(
              `${f.path}: ${fact} is a hard-coded literal on a 'row' call site. ` +
                'The fact must come off the server-carried row — inferring it from a server ' +
                'predicate nothing rechecks is exactly how CcOverSoftCap shipped a dead link.',
            )
          }
          const collapses = new RegExp(`\\b${fact}\\s*:\\s*[^,}]*dims\\??\\.[^,}]*===`).test(arg)
          if (collapses) {
            bad.push(
              `${f.path}: ${fact} collapses a dims value with ===, so an absent or null ` +
                'dim reads as a stated `false`. Use dimFact(row.dims, "<key>") — it returns ' +
                'undefined for an unknown, and the admission rule refuses an unknown.',
            )
          }
        }
      } else if (!/\bhasInScopeWindowRow\s*:/.test(arg)) {
        bad.push(
          `${f.path}: declared 'server-ruled' but does not carry the server's hasInScopeWindowRow verdict.`,
        )
      }
    }
  }
  for (const path of Object.keys(map)) {
    if (!files.some((f) => f.path === path)) {
      bad.push(`${path}: enumerated in CLIENT_CALL_SITES but no longer scanned — stale entry, remove it.`)
    }
  }
  return bad
}

const SERVER_FILES = scan(['server/reporting', 'server/api/v1/reports'], ['.ts'])
const CLIENT_FILES = scan(
  ['app/components/reporting', 'app/pages/reporting', 'app/pages/projects'],
  ['.ts', '.vue'],
)

describe('teammate drill facts — the producers (server)', () => {
  it('scans the real reporting read path (sanity — the roots are non-empty)', () => {
    expect(SERVER_FILES.length).toBeGreaterThanOrEqual(6)
    expect(SERVER_FILES.some((f) => f.path.endsWith('server/reporting/regional.ts'))).toBe(true)
    expect(
      SERVER_FILES.some((f) => f.path.endsWith('server/reporting/engine/over-soft-cap.ts')),
    ).toBe(true)
  })

  it('every teammate-name producer is enumerated and carries the shared drill facts', () => {
    expect(serverViolations(SERVER_FILES, SERVER_PRODUCERS)).toEqual([])
  })

  it('the fact fragments live in exactly one module', () => {
    const homes = SERVER_FILES.filter((f) =>
      /export const TEAMMATE_DRILL_FACTS(?:_AGG)?\s*:/.test(f.code),
    ).map((f) => f.path)
    expect(homes).toEqual(['server/reporting/teammate-drill-facts.ts'])
  })
})

describe('teammate drill facts — the renderers (client)', () => {
  it('scans the real reporting client surfaces (sanity)', () => {
    expect(CLIENT_FILES.length).toBeGreaterThanOrEqual(10)
    expect(CLIENT_FILES.some((f) => f.path === DRILL_CONTRACT_MODULE)).toBe(true)
  })

  it('every teammate-name renderer is enumerated and passes both facts', () => {
    expect(clientViolations(CLIENT_FILES, CLIENT_CALL_SITES)).toEqual([])
  })
})

describe('the gate fires on a NEW unguarded producer', () => {
  const serverBaseline = serverViolations(SERVER_FILES, SERVER_PRODUCERS).length
  const clientBaseline = clientViolations(CLIENT_FILES, CLIENT_CALL_SITES).length

  it('a new SERVER query that names a teammate without the facts is rejected', () => {
    const newProducer: ScannedFile = {
      path: 'server/reporting/engine/shiny-new-axis.ts',
      code: `
        const rows = await tx.execute(sql\`
          SELECT u.teammate_id::text AS key, COALESCE(t.display_name, t.email) AS label,
                 COALESCE(SUM(u.cost_usd), 0)::text AS value
          FROM v_complete_usage u JOIN teammate t ON t.id = u.teammate_id
          GROUP BY u.teammate_id, t.display_name, t.email\`)
      `,
    }
    const violations = serverViolations([...SERVER_FILES, newProducer], SERVER_PRODUCERS)
    expect(violations).toHaveLength(serverBaseline + 1)
    expect(violations.join('\n')).toContain('shiny-new-axis.ts')
    expect(violations.join('\n')).toContain('UNENUMERATED')
  })

  it('an EXISTING producer that grows a second unguarded query is rejected', () => {
    const grown = SERVER_FILES.map((f) =>
      f.path === 'server/reporting/regional.ts'
        ? { ...f, code: f.code + '\nSELECT COALESCE(t.display_name, t.email) AS name FROM teammate t\n' }
        : f,
    )
    const violations = serverViolations(grown, SERVER_PRODUCERS)
    expect(violations).toHaveLength(serverBaseline + 1)
    expect(violations.join('\n')).toContain('MARKER COUNT MOVED')
  })

  it('a hand-rolled bool_or fact column is rejected even inside an enumerated file', () => {
    const handRolled = SERVER_FILES.map((f) =>
      f.path === 'server/reporting/engine/drivers.ts'
        ? { ...f, code: f.code.replace('${TEAMMATE_DRILL_FACTS_AGG}', 'bool_or(t.provisional) AS is_provisional') }
        : f,
    )
    const violations = serverViolations(handRolled, SERVER_PRODUCERS)
    expect(violations.join('\n')).toContain('HAND-ROLLED drill fact')
  })

  it('a new CLIENT renderer that omits isProvisional is rejected', () => {
    const newRenderer: ScannedFile = {
      path: 'app/components/reporting/regional/ShinyNewCard.vue',
      code: `
        function targetFor(r) {
          return teammateDrillTarget(grants, { id: r.teammateId, isActive: r.isActive }, frame)
        }
      `,
    }
    const violations = clientViolations([...CLIENT_FILES, newRenderer], CLIENT_CALL_SITES)
    expect(violations).toHaveLength(clientBaseline + 1)
    expect(violations.join('\n')).toContain('UNENUMERATED teammate-name renderer')
  })

  it('an ENUMERATED client site that reverts to a hard-coded fact is rejected', () => {
    const reverted = CLIENT_FILES.map((f) =>
      f.path === 'app/components/reporting/cost-centre/CcOverSoftCap.vue'
        ? {
            ...f,
            code: f.code.replace(
              /\{ id: r\.teammateId,[^}]*\}/,
              '{ id: r.teammateId, isActive: true, isProvisional: false }',
            ),
          }
        : f,
    )
    const violations = clientViolations(reverted, CLIENT_CALL_SITES)
    expect(violations.join('\n')).toContain('hard-coded literal')
  })

  it('a hand-built /reporting/teammate/ link anywhere but the contract module is rejected', () => {
    const bypass: ScannedFile = {
      path: 'app/components/reporting/regional/Bypass.vue',
      code: `<NuxtLink :to="\`/reporting/teammate/\${row.key}\`">{{ row.label }}</NuxtLink>`,
    }
    const violations = clientViolations([...CLIENT_FILES, bypass], CLIENT_CALL_SITES)
    expect(violations).toHaveLength(clientBaseline + 1)
    expect(violations.join('\n')).toContain('builds a /reporting/teammate/ URL directly')
  })
})
