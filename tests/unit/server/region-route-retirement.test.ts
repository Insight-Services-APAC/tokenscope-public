// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const REPORTS_ROUTES = join(ROOT, 'server', 'api', 'v1', 'reports')
const COMPONENTS = join(ROOT, 'app', 'components', 'reporting')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

describe('the retired route families are gone — /reports/regional and /reports/across-regions 404', () => {
  for (const retired of ['regional', 'across-regions']) {
    it(`server/api/v1/reports/${retired}/ does not exist`, () => {
      expect(
        existsSync(join(REPORTS_ROUTES, retired)),
        `server/api/v1/reports/${retired}/ still exists — that route still serves, so it does not 404`,
      ).toBe(false)
    })
  }

  it('the Region family serves BOTH widths from one route set', () => {
    const region = readdirSync(join(REPORTS_ROUTES, 'region')).sort()
    expect(region).toEqual([
      'active-trend.get.ts',
      'behaviour.get.ts',
      'drivers.get.ts',
      'index.get.ts',
      'reporting-lines.get.ts',
      'seasonality.get.ts',
      'trend.get.ts',
    ])
  })

  it('the whole-company answer is a WIDTH of those routes, not a second route', () => {
    const named = walk(REPORTS_ROUTES).filter((f) =>
      /across|whole-?company|all-?regions/i.test(f.slice(REPORTS_ROUTES.length)),
    )
    expect(named, `these route files name a whole-company route: ${named.join(', ')}`).toEqual([])
  })
})

describe('no CLIENT code still calls a retired endpoint', () => {
  it('nothing under app/ requests /reports/regional* or /reports/across-regions*', () => {
    const offenders: string[] = []
    for (const f of walk(join(ROOT, 'app'))) {
      if (!/\.(ts|vue)$/.test(f)) continue
      const code = stripComments(readFileSync(f, 'utf8'))
      if (/\/reports\/(regional|across-regions)\b/.test(code)) offenders.push(f)
    }
    expect(offenders, `still calling a retired endpoint: ${offenders.join(', ')}`).toEqual([])
  })
})

describe('the shell mounts one component per scope', () => {
  const shell = readFileSync(join(ROOT, 'app', 'pages', 'reporting', 'index.vue'), 'utf8')
  const body = stripComments(shell)

  it('renders exactly four scope components, one per REPORT_SCOPES entry', () => {
    const mounted = [...body.matchAll(/<ReportingScope(\w+)\b/g)].map((m) => m[1])
    expect(mounted.sort()).toEqual(['AiBudget', 'CostCentre', 'Finance', 'Region'])
  })

  it('never mounts a width container directly — both go through ScopeRegion', () => {
    expect(body).not.toMatch(/<ReportingScopeAcrossRegions\b/)
    expect(body).not.toMatch(/<ReportingScopeRegional\b/)
  })

  it('ScopeRegion is the ONLY mount point for the two width containers', () => {
    const mounters: string[] = []
    for (const f of walk(COMPONENTS)) {
      if (!f.endsWith('.vue')) continue
      if (f.endsWith('ScopeRegion.vue')) continue
      const code = stripComments(readFileSync(f, 'utf8'))
      if (/<ScopeAcrossRegions\b|<ScopeRegional\b/.test(code)) mounters.push(f)
    }
    expect(
      mounters,
      `these components also mount a width container: ${mounters.join(', ')}`,
    ).toEqual([])
  })

  it('the scope tabs are the live scopes — no retired label survives', () => {
    expect(body).toMatch(/region:\s*'Region'/)
    expect(body).not.toMatch(/across:\s*'/)
    expect(body).not.toMatch(/regional:\s*'/)
  })
})
