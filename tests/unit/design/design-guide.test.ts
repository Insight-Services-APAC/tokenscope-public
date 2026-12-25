import { describe, expect, it } from 'vitest'
import baseline from './design-guide-baseline.json'
import { chartPath, countEmDash, countHex, nuxtName, personalFiles, ratchet, read, repo, UI_GUIDE, unlisted, type Repo } from './guide-scan'

// why(invariant): every dependency is listed, the interface ones apart, because a new chart or icon library cannot be told by its name.
const INTERFACE = ['@nuxt/ui', 'echarts', 'nuxt-echarts', 'tailwindcss', 'vue', 'vue-echarts', 'nuxt']
const OTHER = [
  '@azure/identity', '@azure/monitor-query', '@modelcontextprotocol/core', '@modelcontextprotocol/server', 'consola', 'drizzle-orm',
  'nodemailer', 'nuxt-oidc-auth', 'nuxt-security', 'postgres', 'tsx', 'zod', '@nuxt/eslint', '@playwright/cli', '@playwright/test',
  '@testcontainers/postgresql', '@types/node', '@types/nodemailer', '@vitejs/plugin-vue', '@vue/test-utils', 'drizzle-kit', 'eslint',
  'happy-dom', 'playwright-chromium', 'prettier', 'typescript', 'vitest', 'vue-tsc',
]

const counts = (count: (source: string) => number) => new Map(personalFiles().map((f) => [f, count(read(f))] as const).filter(([, n]) => n > 0))

describe('design guide checks', () => {
  it('looks at the personal pages and the kit', () => {
    expect(personalFiles()).toEqual(expect.arrayContaining(['app/pages/index.vue', 'app/components/kit/KitCard.vue']))
  })

  it('no hex colour in a personal page or the kit', () => {
    expect(ratchet(counts(countHex), baseline.hex, 'Colours come from tokens in app/assets/css/brand-tokens.css.')).toEqual([])
  })

  it('no em dash in their copy', () => {
    expect(ratchet(counts(countEmDash), baseline.emDash, 'No em dashes in copy.')).toEqual([])
  })

  it('no personal page or kit piece loads ECharts or the reporting charts, even through what it uses', () => {
    const r = repo()
    const chains = new Map(personalFiles().flatMap((f) => {
      const chain = chartPath(f, r)
      return chain ? [[f, chain.join(' > ')] as const] : []
    }))
    expect(ratchet(new Map([...chains.keys()].map((f) => [f, 1])), baseline.charts, "Charts on these pages are the kit's own SVG."), [...chains.values()].join('\n')).toEqual([])
  })

  it('no new dependency without a decision', () => {
    const added = unlisted(JSON.parse(read('package.json')), [...INTERFACE, ...OTHER])
    expect(added, `New dependency ${added.join(', ')}: ${UI_GUIDE}`).toEqual([])
  })
})

describe('each check can fail', () => {
  it('finds a hex colour and not an anchor, an entity or a comment', () => {
    expect(countHex('<i style="color:#fff; background: #8468A0" />')).toBe(2)
    expect(countHex('<a href="#worklist">&#8212;</a> // see #123\n<!-- #fff -->')).toBe(0)
  })

  it('finds an em dash in copy and not in a comment', () => {
    expect(countEmDash("<p>Over \u2014 by $5</p><p>&mdash;</p>")).toBe(2)
    expect(countEmDash("// a \u2014 b\nconst x = 1 /* \u2014 */")).toBe(0)
  })

  it('follows imports, component tags and auto-imports to a chart', () => {
    const files: Record<string, string> = {
      'app/pages/index.vue': '<template><HomeCard /></template>',
      'app/components/home/Card.vue': "<script setup>\nimport { pick } from '../../utils/pick'\n</script>",
      'app/utils/pick.ts': 'export const pick = () => useDraw()',
      'app/composables/useDraw.ts': "export const useDraw = () => import('echarts/core')",
      'app/pages/usage/index.vue': '<template><LazyReportingChartsBar /></template>',
      'app/components/reporting/charts/Bar.vue': '<template><div /></template>',
      'app/components/kit/KitType.vue': "<script setup>\nimport type { X } from 'echarts'\n</script>",
      'app/components/kit/barrel.ts': "import type { X } from './types'\nexport { init } from 'echarts'",
      'app/components/kit/types.ts': "export type { X } from 'echarts'",
    }
    const fake: Repo = {
      read: (f) => files[f]!,
      exists: (f) => f in files,
      components: new Map([['HomeCard', 'app/components/home/Card.vue'], ['ReportingChartsBar', 'app/components/reporting/charts/Bar.vue']]),
      autoImports: new Map([['useDraw', 'app/composables/useDraw.ts']]),
    }
    expect(chartPath('app/pages/index.vue', fake)?.at(-1)).toBe('echarts/core')
    expect(chartPath('app/pages/usage/index.vue', fake)?.at(-1)).toBe('app/components/reporting/charts/Bar.vue')
    expect(chartPath('app/components/kit/KitType.vue', fake)).toBeNull()
    expect(chartPath('app/components/kit/barrel.ts', fake)?.at(-1)).toBe('echarts')
    expect(chartPath('app/components/kit/types.ts', fake)).toBeNull()
    expect(nuxtName('kit/KitCard.vue')).toBe('KitCard')
  })

  it('fails on a count that grew, and on one that fell without the baseline', () => {
    expect(ratchet(new Map([['a.vue', 2]]), { 'a.vue': 1 }, 'rule')).toEqual(['a.vue: 1 new. rule'])
    expect(ratchet(new Map(), { 'a.vue': 1 }, 'rule')[0]).toContain('lower it')
  })

  it('names a dependency nobody listed', () => {
    expect(unlisted({ dependencies: { vue: '3' }, devDependencies: { 'chart.js': '4' } }, ['vue'])).toEqual(['chart.js'])
  })
})
