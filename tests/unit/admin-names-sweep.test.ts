// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { defineComponent, h, ref, Suspense, watch } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import RegionsIndex from '../../app/pages/admin/regions/index.vue'
import RegionPage from '../../app/pages/admin/regions/[id].vue'
import ProjectsPage from '../../app/pages/admin/projects/index.vue'
import InstancesPage from '../../app/pages/admin/instances.vue'
import ActivityTagsPage from '../../app/pages/admin/activity-tags.vue'

const ROOT = join(__dirname, '..', '..')
const EM_DASH = '—'

const ALLOWED: Record<string, string> = {
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.vue') ? [p] : []
  })
}

const FILES = [
  ...walk(join(ROOT, 'app/pages/admin')),
  ...walk(join(ROOT, 'app/components/admin')),
  join(ROOT, 'app/layouts/admin.vue'),
].map((abs) => relative(ROOT, abs))

function stripComments(html: string): string {
  let out = html
  for (;;) {
    const open = out.indexOf('<!--')
    if (open < 0) return out
    const close = out.indexOf('-->', open + 4)
    out = out.slice(0, open) + (close < 0 ? out.slice(open + 4) : out.slice(close + 3))
  }
}

export function emptyValueDashes(source: string): string[] {
  const out: string[] = []
  const { descriptor } = parse(source)
  const template = stripComments(descriptor.template?.content ?? '')
  for (const m of template.matchAll(new RegExp(`>\\s*${EM_DASH}\\s*<`, 'g'))) out.push(m[0])
  for (const m of template.matchAll(new RegExp(`(['"\`])${EM_DASH}\\1`, 'g'))) out.push(m[0])
  const script = descriptor.scriptSetup?.content ?? descriptor.script?.content ?? ''
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && node.text.trim() === EM_DASH) out.push(`'${EM_DASH}'`)
    if (ts.isIdentifier(node) && node.text === 'EM_DASH') out.push('EM_DASH')
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('x.ts', script, ts.ScriptTarget.Latest, true))
  return out
}

const CODE = /__[A-Za-z][A-Za-z0-9_]*__/

export function codesInCopy(source: string): string[] {
  const out: string[] = []
  const { descriptor } = parse(source)
  const template = stripComments(descriptor.template?.content ?? '')
  for (const m of template.matchAll(new RegExp(CODE, 'g'))) out.push(m[0])
  const script = descriptor.scriptSetup?.content ?? descriptor.script?.content ?? ''
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && CODE.test(node.text)) out.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('x.ts', script, ts.ScriptTarget.Latest, true))
  return out
}

describe('844 (a) admin sources: no em dash for an empty value, no reserved code in copy', () => {
  it('finds the files it is meant to check (the scan is live)', () => {
    expect(FILES.length).toBeGreaterThan(40)
    expect(FILES).toContain('app/pages/admin/regions/[id].vue')
    expect(FILES).toContain('app/components/admin/EntityTable.vue')
  })

  for (const file of FILES) {
    if (ALLOWED[file]) continue
    it(file, () => {
      const src = readFileSync(join(ROOT, file), 'utf8')
      expect(emptyValueDashes(src)).toEqual([])
      expect(codesInCopy(src)).toEqual([])
    })
  }

  it('the detectors catch what they are for (negative control)', () => {
    const sfc = (body: string, script = '') => `<script setup>${script}</script>\n<template>${body}</template>`
    expect(emptyValueDashes(sfc(`<td>${EM_DASH}</td>`))).toHaveLength(1)
    expect(emptyValueDashes(sfc(`<p>{{ a }} ${EM_DASH} {{ b }}</p>`))).toEqual([])
    expect(emptyValueDashes(sfc(`<td>{{ x ?? '${EM_DASH}' }}</td>`))).toHaveLength(1)
    expect(emptyValueDashes(sfc('<td />', `const a = x ?? '${EM_DASH}'`))).toHaveLength(1)
    expect(emptyValueDashes(sfc('<td />', `const EM_DASH = 1`))).toHaveLength(1)
    expect(emptyValueDashes(sfc(`<p>one ${EM_DASH} two</p>`, `// '${EM_DASH}'\nconst a = 1`))).toEqual([])
    expect(emptyValueDashes(sfc(`<!-- ${EM_DASH} --><p />`))).toEqual([])
    expect(emptyValueDashes(sfc(`<!<!-- x -->-- ${EM_DASH} --><p />`))).toEqual([])
    expect(codesInCopy(sfc('<p>__unassigned__</p>'))).toHaveLength(1)
    expect(codesInCopy(sfc('<p />', "const a = '__UNPLACED__'"))).toHaveLength(1)
    expect(codesInCopy(sfc('<p>{{ unitName(node) }}</p>', 'const a = UNPLACED_UNIT_CODE'))).toEqual([])
  })
})


const REGION_APAC = '9a1e0000-0000-4000-8000-0000000000a1'
const REGION_HOLD = '9a1e0000-0000-4000-8000-0000000000a2'
const UNIT_BU = '9a1e0000-0000-4000-8000-0000000000b1'
const UNIT_HOLD = '9a1e0000-0000-4000-8000-0000000000b2'
const PROJ_1 = '9a1e0000-0000-4000-8000-0000000000c1'
const PROJ_2 = '9a1e0000-0000-4000-8000-0000000000c2'
const INST_1 = '9a1e0000-0000-4000-8000-0000000000d1'
const TAG_1 = '9a1e0000-0000-4000-8000-0000000000e1'

const REGIONS = {
  regions: [
    { id: REGION_APAC, code: 'global-it', display_name: 'global-it' },
    { id: REGION_HOLD, code: '__unassigned__', display_name: '__unassigned__' },
  ],
}

const STUBS = {
  UiPageHead: { props: ['title', 'sub', 'eyebrow'], template: '<div><h1>{{ title }}</h1><p>{{ sub }}</p><slot name="actions" /></div>' },
  UiKpi: { props: ['label', 'value', 'sub'], template: '<div>{{ label }} {{ value }} {{ sub }}</div>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiButton: { template: '<button type="button"><slot /></button>' },
  UiCard: { template: '<div><slot /></div>' },
  UiEmptyState: { props: ['headline', 'sub'], template: '<div>{{ headline }} {{ sub }}</div>' },
  UiFetchErrorBanner: { template: '<div />' },
  UiAuxFetchError: { template: '<span />' },
  AdminHelpLink: { template: '<span />' },
  AdminResultToast: { template: '<div />' },
  AdminTabs: { props: ['tabs'], template: '<div><span v-for="t in tabs" :key="t.key" :data-testid="`tab-${t.key}`">{{ t.label }} {{ t.count }}</span></div>' },
  OrgUnitDialog: { template: '<div />' },
  MoveOrgUnitDialog: { template: '<div />' },
  BulkPlaceDialog: { template: '<div />' },
  ReResolvePlacementDialog: { template: '<div />' },
  DefaultUnitClustersDialog: { template: '<div />' },
  RegionLeadersModal: { template: '<div />' },
  CouOwnersModal: { template: '<div />' },
  ProjectEditDialog: { template: '<div />' },
  ProjectMembersModal: { template: '<div />' },
  SetBudgetDialog: { template: '<div />' },
  AlertsAlertList: { template: '<div />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

function stubNuxt(opts: { role?: string; fetchData: (url: string) => unknown; route?: Record<string, unknown> }) {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('useSession', () => ({ session: ref({ role: opts.role ?? 'platform-admin', regionId: REGION_APAC }) }))
  vi.stubGlobal('useRoute', () => ({ query: {}, params: {}, ...(opts.route ?? {}) }))
  vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
  vi.stubGlobal('useLazyFetch', (url: unknown) => {
    const u = typeof url === 'function' ? (url as () => string)() : String(url)
    return { data: ref(structuredClone(opts.fetchData(u))), error: ref(null), refresh: vi.fn(async () => {}) }
  })
  vi.stubGlobal('useFetch', async (url: unknown) => {
    const u = typeof url === 'function' ? (url as () => string)() : String(url)
    return { data: ref(structuredClone(opts.fetchData(u))), error: ref(null) }
  })
  vi.stubGlobal('useAdminBreadcrumbTail', () => ({ setTail: vi.fn() }))
  vi.stubGlobal('createError', (e: unknown) => Object.assign(new Error('createError'), e))
  vi.stubGlobal('navigateTo', vi.fn())
  vi.stubGlobal('apiErrorDetail', (_e: unknown, fallback: string) => fallback)
  vi.stubGlobal('$fetch', vi.fn(async () => ({})))
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const textOf = (w: { text(): string }) => w.text().replace(/\s+/g, ' ')

function expectNoCodesOrDashes(text: string, dashes = true) {
  expect(text).not.toMatch(CODE)
  expect(text).not.toContain('apac-aibs')
  expect(text).not.toContain('global-it')
  if (dashes) expect(text).not.toMatch(new RegExp(`(^|\\s)${EM_DASH}(\\s|$)`))
}

describe('844 (b) changed pages render names, not codes', () => {
  it('Regions: "Not in a region" and "Global IT", and every link is the readable address except the holding region', async () => {
    stubNuxt({ fetchData: () => REGIONS })
    const w = mount(RegionsIndex, { global: { stubs: STUBS } })
    await flushPromises()
    const text = textOf(w)
    expect(text).toContain('Not in a region')
    expect(text).toContain('Global IT')
    expectNoCodesOrDashes(text)
    const hrefs = w.findAll('a').map((a) => a.attributes('href'))
    expect(hrefs).toContain('/admin/regions/global-it')
    expect(hrefs).toContain(`/admin/regions/${REGION_HOLD}`)
  })

  it('Region page: unit names only, the holding unit is "Unplaced", and the card agrees with the tab', async () => {
    const node = (id: string, code: string, name: string, depth: number, type: string) => ({
      id, parent_id: null, path: code, depth, code, display_name: name, unit_type: type,
      is_cost_owning_unit: type === 'bu', teammate_count: 3, project_count: 1, owners: [], is_default: false, default_occupancy: null,
    })
    stubNuxt({
      route: { params: { id: REGION_APAC } },
      fetchData: (u) => {
        if (u.includes('/api/v1/admin/region/')) {
          return {
            region: { id: REGION_APAC, code: 'global-it', display_name: 'global-it' },
            counts: { org_units: 2, bus: 1, teammates: 6, projects: 2, projects_onboarded: 1 },
            connector: { label: 'None', status: 'none' },
            checklist: { items: [], progress_pct: 0, done: 0, in_progress: 0, todo: 0 },
          }
        }
        if (u.includes('/org-units')) {
          return {
            default_unit_warn_threshold: 5,
            nodes: [node(UNIT_BU, 'apac-aibs', 'AI Business Solutions', 1, 'bu'), node(UNIT_HOLD, '__UNPLACED__', '__UNPLACED__', 1, 'holding')],
          }
        }
        if (u.includes('/directory-region-rules')) return { rules: [] }
        if (u.includes('/teammates')) return { teammates: [], total: 6, unfiltered_total: 6, spend_window: { start: '2026-11-01', end: '2026-11-30' } }
        if (u.includes('/project-lifecycle')) return null
        return null
      },
    })
    const Host = defineComponent({ render: () => h(Suspense, null, { default: () => h(RegionPage) }) })
    const w = mount(Host, { global: { stubs: STUBS } })
    await flushPromises()
    const text = textOf(w)
    expect(text).toContain('Global IT region')
    expect(text).toContain('AI Business Solutions')
    expect(text).toContain('Unplaced')
    expectNoCodesOrDashes(text, false)
    const tabCount = Number(w.get('[data-testid="tab-cost-centres"]').text().match(/(\d+)\s*$/)![1])
    expect(text).toContain(`Org units ${tabCount} across 1 business unit`)
  })

  it('Projects: name first with the code small beneath, no empty WBS column, one actions menu, no "can\'t delete" text', async () => {
    const proj = (id: string, code: string, name: string, deletable: boolean) => ({
      id, code, display_name: name, wbs_code: null, type: 'billable', cou_display_name: 'AI Business Solutions',
      cost_owning_unit_id: UNIT_BU, is_onboarded: true, repo_count: deletable ? 0 : 2, is_authorised: true, end_date: null, ended: false,
      deletable, has_spend: !deletable, member_count: 1, has_budget: false, allocation_id: null,
    })
    stubNuxt({
      fetchData: (u) => (u.includes('/projects')
        ? { projects: [proj(PROJ_1, 'ALPHA-1', 'Alpha', false), proj(PROJ_2, 'BETA-2', 'Beta', true)], total: 2, offset: 0 }
        : u.includes('/org-units') ? { nodes: [] } : REGIONS),
    })
    const w = mount(ProjectsPage, { global: { stubs: STUBS }, attachTo: document.body })
    await flushPromises()
    const text = textOf(w)
    expect(text).not.toContain('WBS')
    expect(text).not.toMatch(/can.t delete/i)
    expectNoCodesOrDashes(text)
    expect(w.findAll('thead th').map((t) => t.text())[0]).toBe('Project')
    expect(w.get(`[data-testid="project-name-${PROJ_1}"]`).text()).toContain('Alpha')
    expect(w.findAll('[data-testid^="project-actions-"]')).toHaveLength(2)
    expect(w.find('[data-testid^="project-edit-"]').exists()).toBe(false)
    await w.get(`[data-testid="project-actions-${PROJ_1}"]`).trigger('click')
    await flushPromises()
    expect(document.body.querySelector(`[data-testid="project-edit-${PROJ_1}"]`)).not.toBeNull()
    expect(document.body.querySelector(`[data-testid="project-delete-${PROJ_1}"]`)).toBeNull()
    await w.get(`[data-testid="project-actions-${PROJ_2}"]`).trigger('click')
    await flushPromises()
    expect(document.body.querySelector(`[data-testid="project-delete-${PROJ_2}"]`)).not.toBeNull()
    w.unmount()
  })

  it('Devices: a friendly label, the hash small, no em dash for a missing time or spend', async () => {
    stubNuxt({
      fetchData: (u) => (u.includes('/instances')
        ? {
            region: REGION_APAC, total: 1, offset: 0, tools: ['copilot-cli'],
            instances: [{
              instance_id: INST_1, tool: 'copilot-cli', display_name: null, project: null, ts_start: '2026-11-01T00:00:00Z',
              ts_actual_end: null, last_emission: null, spend_usd_mtd: null, revoked: false, state: 'idle',
              teammate_id: UNIT_BU, teammate_email: 'ali.khan@example.com', teammate_display_name: 'Ali Khan', client_platform: 'win32-x64',
            }],
          }
        : REGIONS),
    })
    const w = mount(InstancesPage, { global: { stubs: STUBS } })
    await flushPromises()
    const text = textOf(w)
    expect(w.get(`[data-testid="admin-instances-name-${INST_1}"]`).text()).toMatch(/^Ali's .+, Windows$/)
    expect(text).toContain(INST_1.slice(0, 8))
    expectNoCodesOrDashes(text)
  })

  it('Activity tags: capitalised labels, no empty Sort column, and no "Added to" line before anything is added', async () => {
    const tag = (id: string, label: string) => ({ id, region_id: null, label, is_standard: true, sort_order: 0, is_active: true, scope: 'global' })
    stubNuxt({
      fetchData: (u) => (u.includes('/activity-types')
        ? { region_id: REGION_APAC, activity_types: [tag(TAG_1, 'development'), tag('9a1e0000-0000-4000-8000-0000000000e2', 'code-review')] }
        : REGIONS),
    })
    const w = mount(ActivityTagsPage, { global: { stubs: STUBS } })
    await flushPromises()
    const text = textOf(w)
    expect(text).toContain('Development')
    expect(text).toContain('Code review')
    expect(text).not.toMatch(/\bdevelopment\b/)
    expect(w.findAll('thead th').map((t) => t.text())).not.toContain('Sort')
    expect(text).not.toMatch(/Added to/)
    expectNoCodesOrDashes(text)
  })
})
