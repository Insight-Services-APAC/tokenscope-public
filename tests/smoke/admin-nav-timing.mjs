import { chromium } from 'playwright-chromium'
import { allAdminNavItems, roleMeetsAccess, matchAdminNavItem, entryForItem, navItemOffered, NO_OFFERS } from '../../shared/nav/admin-nav.ts'
import { getPersona } from '../../shared/auth/roles.ts'

const base = process.env.BASE_URL ?? 'http://127.0.0.1:3450'
const DELAY = Number(process.env.DELAY_MS ?? 1500)
const SHELL_BUDGET = Number(process.env.SHELL_BUDGET_MS ?? 500)
const PERSONAS = (process.env.PERSONAS ?? 'admin').split(',').map((p) => p.trim()).filter(Boolean)
const ONLY = new Set((process.env.ROUTES ?? '').split(',').map((p) => p.trim().split('?')[0]).filter(Boolean))
const WARM = process.env.WARM === '1'
const NO_DATA = new Set(['/admin/help', '/admin/settings', '/admin/region', '/admin/policies'])
const REDIRECTS = new Map([
  ['/admin/policies', '/admin/policies/report-access'],
  ['/admin/settings', '/admin/system'],
])
const BUSY_CLEAR_TIMEOUT = DELAY + 20000
const LATE_GRACE = Number(process.env.LATE_GRACE_MS ?? 1000)
const HUB = '/admin'
const HUB_LAUNCH_PAD = '/admin/help'
const launchPadFor = (href) => (href.split('?')[0] === HUB ? HUB_LAUNCH_PAD : HUB)
const markerFor = (path) => `main [data-admin-page="${REDIRECTS.get(path) ?? path}"]`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
const rows = []
const discovered = new Set()
const clientErrors = []
const executedPersonas = new Set()
const executedRoutes = new Set()
const browser = await chromium.launch()

async function runPersona(persona) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  const pageErrors = []
  let phase = 'login'
  const requestOwner = new WeakMap()
  const errorsByOwner = new Map()
  const ownerErrors = (owner) => {
    let s = errorsByOwner.get(owner)
    if (!s) errorsByOwner.set(owner, (s = new Set()))
    return s
  }
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push(m.text())
  })
  page.on('request', (r) => requestOwner.set(r, phase))
  page.on('response', (r) => {
    const status = r.status()
    if (status < 400) return
    const owner = requestOwner.get(r.request()) ?? phase
    if (status >= 500) ownerErrors(owner).add(`${status} ${r.url()}`)
    else clientErrors.push(`${persona} ${owner}: ${status} ${r.url()}`)
  })
  await page.route('**/api/v1/admin/**', async (route) => {
    await new Promise((r) => setTimeout(r, DELAY))
    await route.continue()
  })

  async function landOn(path) {
    await page.goto(`${base}${path}`, { waitUntil: 'networkidle' })
    await page.waitForSelector(markerFor(path), { timeout: 30000 })
    if (path === HUB) await page.waitForSelector('[data-testid="admin-hub"]', { timeout: 30000 })
    await page
      .waitForFunction(() => !document.querySelector('main [aria-busy="true"]'), null, { timeout: BUSY_CLEAR_TIMEOUT })
      .catch(() => {})
  }

  try {
    await page.goto(`${base}/login`, { waitUntil: 'networkidle' })
    await page.click(`[data-testid="persona-${persona}"]`)
    await page.waitForURL((u) => !u.pathname.endsWith('/login'), { timeout: 30000 })
    phase = 'hub'
    await landOn(HUB)

    const links = await page.$$eval('[data-testid^="admin-nav-"]', (els) =>
      els.map((e) => ({ id: e.dataset.testid, href: e.getAttribute('href') })),
    )
    const entryLinks = links.filter((t) => t.href?.startsWith('/admin'))
    const tabHrefs = entryLinks.flatMap((t) => {
      const entry = entryForItem(matchAdminNavItem(t.href))
      return (entry?.items ?? []).filter((i) => navItemOffered(i, NO_OFFERS) && roleMeetsAccess(getPersona(persona)?.role, i.access)).map((i) => ({ id: `admin-section-tab-${i.testid}`, href: i.to, via: t.href }))
    })
    const all = [...entryLinks, ...tabHrefs.filter((t) => !entryLinks.some((e) => e.href === t.href))]
    for (const t of all) discovered.add(t.href)
    const targets = all.filter((t) => ONLY.size === 0 || ONLY.has(t.href.split('?')[0]))
    if (all.length === 0) {
      failures.push(`${persona}: no admin sidebar links discovered`)
      return
    }

    for (const t of targets) {
      const owner = t.href
      phase = `launch-pad for ${owner}`
      if (WARM) {
        await page.goto(`${base}${t.href}`, { waitUntil: 'networkidle' }).catch(() => {})
      }
      await landOn(t.via ?? launchPadFor(owner))
      phase = owner
      const path = t.href.split('?')[0]
      const sel = markerFor(path)
      const t0 = Date.now()
      let tShell = null
      let busySeen = false
      let clickError = null
      const clicked = page.click(`[data-testid="${t.id}"]`, { timeout: 10000 }).catch((e) => {
        clickError = e instanceof Error ? e.message.split('\n')[0] : String(e)
      })
      const deadline = t0 + DELAY + 15000
      while (Date.now() < deadline) {
        const [shell, busy] = await Promise.all([
          page.$(sel).then((h) => Boolean(h)).catch(() => false),
          page.$('main [aria-busy="true"]').then((h) => Boolean(h)).catch(() => false),
        ])
        if (clickError) break
        if (tShell == null && shell) tShell = Date.now() - t0
        if (busy && tShell != null) busySeen = true
        if (tShell != null && (busySeen || NO_DATA.has(path))) break
        if (tShell != null && Date.now() - t0 > DELAY + 500) break
        await sleep(25)
      }
      let tData = null
      let busyCleared = true
      await page
        .waitForFunction(() => !document.querySelector('main [aria-busy="true"]'), null, { timeout: BUSY_CLEAR_TIMEOUT })
        .then(() => {
          tData = Date.now() - t0
        })
        .catch(() => {
          busyCleared = false
        })
      await clicked
      const problems = []
      if (clickError) problems.push(`click on [data-testid="${t.id}"] failed: ${clickError}`)
      if (tShell == null) problems.push(`shell marker ${sel} never appeared in ${Date.now() - t0}ms`)
      else if (tShell > SHELL_BUDGET) problems.push(`shell at ${tShell}ms (> ${SHELL_BUDGET}ms budget)`)
      if (!NO_DATA.has(path) && !busySeen) problems.push('no aria-busy loading state before data landed')
      if (!busyCleared) problems.push(`busy state never cleared — data never landed (aria-busy still set ${BUSY_CLEAR_TIMEOUT}ms after the click)`)
      const seen5xx = [...ownerErrors(owner)]
      if (seen5xx.length) problems.push(`HTTP 5xx: ${seen5xx.join(', ')}`)
      rows.push({ persona, route: owner, tShell, tData, busySeen, serverErrors: seen5xx, problems })
      executedPersonas.add(persona)
      executedRoutes.add(owner)
      if (problems.length) failures.push(`${persona} ${owner}: ${problems.join('; ')}`)
    }
  } catch (err) {
    failures.push(`harness (${persona}): ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    phase = 'teardown'
    await sleep(LATE_GRACE)
    await context.close()
  }
  for (const [owner, set] of errorsByOwner) {
    const row = rows.find((r) => r.persona === persona && r.route === owner)
    const late = [...set].filter((e) => !row?.serverErrors.includes(e))
    if (!late.length) continue
    if (row) {
      row.serverErrors.push(...late)
      failures.push(`${persona} ${owner}: HTTP 5xx landing after the route's window (started under it): ${late.join(', ')}`)
    } else {
      failures.push(`${persona} HTTP 5xx during ${owner}: ${late.join(', ')}`)
    }
  }
  if (pageErrors.length) failures.push(`${persona} page errors: ${pageErrors.slice(0, 5).join(' | ')}`)
}

try {
  for (const persona of PERSONAS) {
    const p = getPersona(persona)
    if (!p) {
      failures.push(`harness: unknown persona '${persona}' (see shared/auth/roles.ts DEMO_PERSONAS)`)
      continue
    }
    await runPersona(persona)
  }
} finally {
  await browser.close()
}

if (PERSONAS.length === 0) failures.push('no personas selected — PERSONAS= is empty (default admin)')
if (executedPersonas.size === 0) failures.push('no persona timed a single route — the run asserted nothing')
if (executedRoutes.size === 0) failures.push(`no routes timed${ONLY.size ? ` for ROUTES=${[...ONLY].join(',')}` : ''} — the run asserted nothing`)
const discoveredPaths = new Set([...discovered].map((h) => h.split('?')[0]))
const unmatched = [...ONLY].filter((p) => !discoveredPaths.has(p))
if (unmatched.length) {
  failures.push(`ROUTES= names path(s) no persona's sidebar offers: ${unmatched.join(', ')}`)
}

const roles = PERSONAS.map((k) => getPersona(k)?.role).filter(Boolean)
const expected = allAdminNavItems().filter(
  // why(invariant): the seed offers no preview feature, so an item that needs one offered is not on the page.
  (i) => navItemOffered(i, NO_OFFERS) && roles.some((r) => roleMeetsAccess(r, i.access)) && (ONLY.size === 0 || ONLY.has(i.to.split('?')[0])),
)
if (ONLY.size === 0 && expected.length === 0) {
  failures.push(`no nav items are reachable by ${PERSONAS.join('/')} — coverage would assert nothing`)
}
const untimed = allAdminNavItems().filter((i) => !roles.some((r) => roleMeetsAccess(r, i.access)))
const neverExercised = expected.filter((i) => !discovered.has(i.to))
if (neverExercised.length) {
  failures.push(`nav items never exercised by ${PERSONAS.join('/')}: ${neverExercised.map((i) => `${i.label} (${i.to}, ${i.access})`).join(', ')}`)
}

const table = ['| persona | route | shell ms | data ms | aria-busy | 5xx |', '|---|---|---|---|---|---|']
for (const r of rows) {
  table.push(`| ${r.persona} | ${r.route} | ${r.tShell ?? '—'} | ${r.tData ?? 'null'} | ${r.busySeen ? 'yes' : 'NO'} | ${r.serverErrors.length ? r.serverErrors.join(', ') : '—'} |`)
}
console.warn(table.join('\n'))
console.warn(`admin-nav-timing: nav items never exercised: ${neverExercised.length ? neverExercised.map((i) => i.to).join(', ') : 'none'}`)
if (untimed.length) {
  console.warn(`admin-nav-timing: not timed, no run persona may open them: ${untimed.map((i) => `${i.to} (${i.access})`).join(', ')}`)
}
if (clientErrors.length) console.warn(`admin-nav-timing: ${clientErrors.length} HTTP 4xx response(s) (not fatal): ${[...new Set(clientErrors)].slice(0, 5).join(' | ')}`)
if (failures.length) {
  console.error(`admin-nav-timing: FAIL (${failures.length})\n - ${failures.join('\n - ')}`)
  process.exit(1)
}
console.warn(`admin-nav-timing: PASS — ${rows.length} routes across ${PERSONAS.join('/')} show their shell < ${SHELL_BUDGET}ms with a loading state that clears under a ${DELAY}ms API delay, no 5xx`)
