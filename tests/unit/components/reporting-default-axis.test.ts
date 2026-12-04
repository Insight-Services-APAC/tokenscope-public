// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

const CONTAINERS = [
  { file: 'app/components/reporting/ScopeRegional.vue', role: 'the region owner' },
  {
    file: 'app/components/reporting/ScopeAcrossRegions.vue',
    role: 'whole-company FinOps',
  },
]

const AXIS_LISTS = [
  'app/components/reporting/ScopeRegionalView.vue',
  'app/components/reporting/across/TopDriversCard.vue',
]

describe('the reporting scopes open on PROJECTS, not on people', () => {
  it.each(CONTAINERS)('$file reads its drivers axis from the URL through the project-default resolver (for $role)', ({ file }) => {
    const src = read(file)
    expect(src, `${file} must resolve the axis, not keep its own`).toMatch(
      /const axis = computed\(\(\) => resolveDriversAxis\(rs\.axis\.value/,
    )
    expect(src).not.toMatch(/const axis = ref\(/)
  })

  it('the resolver falls back to project, never to a person view', () => {
    const src = read('app/components/reporting/driver-axes.ts')
    expect(src).toMatch(/DEFAULT_DRIVERS_AXIS = 'project'/)
    expect(src).toMatch(/return DEFAULT_DRIVERS_AXIS/)
  })

  it.each(CONTAINERS)('$file never assigns the axis by hand', ({ file }) => {
    expect(read(file)).not.toMatch(/axis\.value = /)
  })

  it.each(AXIS_LISTS)('%s offers project as a selectable axis, listed first', (file) => {
    const src = read(file)
    const options = [
      ...src.matchAll(/\{\s*value:\s*'([a-z-]+)',\s*label:\s*(?:'[^']+'|[A-Z][A-Z0-9_]*)\s*\}/g),
    ].map((m) => m[1])
    expect(options, `${file} must offer a project axis`).toContain('project')
    expect(options[0], `${file}'s first axis option`).toBe('project')
  })
})

describe('the cost-centre scope does not pivot at all — budgets simply lead', () => {
  const CC_DRILL = 'app/components/reporting/cost-centre/CcDrill.vue'

  it('CcDrill renders the BUDGETS hero before the PEOPLE hero', () => {
    const src = read(CC_DRILL)
    const budgets = src.indexOf('data-testid="cc-hero-budgets"')
    const people = src.indexOf('data-testid="cc-hero-people"')
    expect(budgets, `${CC_DRILL} must render a budgets hero`).toBeGreaterThan(-1)
    expect(people, `${CC_DRILL} must render a people hero`).toBeGreaterThan(-1)
    expect(budgets, 'budgets must come first — the unit of account is the budget (D1)').toBeLessThan(
      people,
    )
  })

  it('CcDrill offers only the two Burn split axes, never a people or practice pivot', () => {
    const src = read(CC_DRILL)
    expect(src).toMatch(/:axis-options="SPLIT_OPTIONS"/)
    expect(src).toMatch(/SPLIT_AXES/)
    expect(src).not.toMatch(/value:\s*'(teammate|practice|surface|model|project)'/)
  })

  it('ScopeCostCentre owns no drivers-axis state to default or reset', () => {
    const src = read('app/components/reporting/ScopeCostCentre.vue')
    expect(src).not.toMatch(/const axis = ref\(/)
    expect(src).not.toMatch(/axis\.value = /)
  })

})
