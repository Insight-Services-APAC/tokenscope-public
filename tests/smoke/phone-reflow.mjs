//
//
import { chromium } from 'playwright-chromium'

const baseUrl = process.env.BASE_URL || 'http://127.0.0.1:3450'
const WIDTH = 390

const REPORT_READY = '[data-testid="regional-data"], [data-testid="across-data"], [data-testid="finance-index-data"], [data-testid="cc-grid-data"], [data-testid="cc-band-period"], [data-testid="report-empty"]'
const ERROR_STATES = [
  'fetch-error-banner',
  'my-consumption-error',
  'my-projects-error',
  'sessions-error',
].map((t) => `[data-testid="${t}"]`).join(', ')
const PLAN = [
  {
    persona: 'developer',
    routes: [
      { path: '/', ready: '[data-testid="my-budget"]', also: '[data-testid="month-compare"]' },
      { path: '/usage', ready: '[data-testid="my-consumption"]', open: 'a[href="#my-sessions"], button:has-text("My sessions")', also: '[data-testid="sessions-shown"]' },
      { path: '/projects', ready: '[data-testid="my-projects"]' },
    ],
  },
  {
    persona: 'finance',
    routes: [
      { path: '/reporting?scope=region', ready: REPORT_READY },
      { path: '/reporting?scope=finance', ready: REPORT_READY },
    ],
  },
  { persona: 'cc-owner', routes: [{ path: '/reporting?scope=cost-centre', ready: REPORT_READY }] },
]

const failures = []
const browser = await chromium.launch()
try {
  for (const { persona, routes } of PLAN) {
    const ctx = await browser.newContext({ viewport: { width: WIDTH, height: 844 } })
    const page = await ctx.newPage()
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' })
    await page.click(`[data-testid="persona-${persona}"]`)
    await page.waitForURL((u) => !u.pathname.endsWith('/login'), { timeout: 30000 })
    for (const { path: route, ready, open, also } of routes) {
      const res = await page.goto(`${baseUrl}${route}`, { waitUntil: 'networkidle', timeout: 60000 })
      const landed = new URL(page.url())
      const wanted = new URL(`${baseUrl}${route}`)
      if (!res || res.status() >= 400 || landed.pathname !== wanted.pathname) {
        failures.push(`${persona} ${route}: did not load (status ${res?.status() ?? 'none'}, landed on ${landed.pathname})`)
        continue
      }
      const shown = await page.waitForSelector(ready, { state: 'visible', timeout: 30000 }).catch(() => null)
      if (!shown) {
        failures.push(`${persona} ${route}: its content never rendered (${ready})`)
        continue
      }
      await page.waitForLoadState('networkidle')
      if (open) {
        await page.click(open)
        // why(invariant): the network is already idle when the click starts its read, so wait for what the click opens.
        if (also) await page.waitForSelector(also, { state: 'visible', timeout: 20000 }).catch(() => null)
        await page.waitForLoadState('networkidle')
      }
      const settled = await page
        .waitForFunction(() => !document.querySelector('main [aria-busy="true"]'), null, { timeout: 15000 })
        .then(() => true, () => false)
      if (!settled) {
        failures.push(`${persona} ${route}: still busy after 15 s, not measured`)
        continue
      }
      const failed = await page.$$eval(ERROR_STATES, (els) =>
        els.filter((e) => e.getClientRects().length > 0).map((e) => e.getAttribute('data-testid')),
      )
      if (failed.length) {
        failures.push(`${persona} ${route}: a read failed (${failed.join(', ')})`)
        continue
      }
      if (also && !(await page.$(also))) {
        failures.push(`${persona} ${route}: ${also} is not on the page`)
        continue
      }
      const marker = await shown.getAttribute('data-testid')
      const r = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth
        const sw = document.documentElement.scrollWidth
        const past = (el) => el.getBoundingClientRect().right > vw + 1
        const held = (el) => {
          let escaping = getComputedStyle(el).position === 'absolute'
          for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
            const cs = getComputedStyle(p)
            if (escaping && (cs.position !== 'static' || cs.transform !== 'none')) escaping = false
            if (!escaping && cs.overflowX !== 'visible' && !past(p)) return true
            if (cs.position === 'absolute') escaping = true
          }
          return false
        }
        const where = (el) => {
          const t = el.closest('[data-testid]')
          return t ? t.getAttribute('data-testid') : '(no testid above)'
        }
        const over = []
        for (const el of document.body.querySelectorAll('*')) {
          const b = el.getBoundingClientRect()
          if (b.width === 0 || !past(el) || held(el) || getComputedStyle(el).position === 'fixed') continue
          if (el.parentElement && el.parentElement !== document.body && past(el.parentElement) && el.parentElement.getBoundingClientRect().width > 0 && !held(el.parentElement)) continue
          const cls = typeof el.className === 'string' ? el.className.slice(0, 100) : ''
          const pos = getComputedStyle(el).position
          over.push(`${el.tagName.toLowerCase()}.${cls.replace(/\s+/g, '.')} left=${Math.round(b.left)} width=${Math.round(b.width)} position=${pos} in ${where(el)}`)
        }
        return { vw, sw, over: over.slice(0, 15) }
      })
      const line = `${persona} ${route} [${marker}]: scrollWidth ${r.sw}, viewport ${r.vw}`
      if (r.sw > r.vw) {
        failures.push(`${line}\n    ${r.over.join('\n    ') || '(no single element found)'}`)
      } else {
        process.stdout.write(`ok  ${line}\n`)
      }
    }
    await ctx.close()
  }
} finally {
  await browser.close()
}

if (failures.length) {
  console.error(`FAIL: pages scroll sideways at ${WIDTH} px wide (issue 791):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
process.stdout.write(`OK: no sideways scroll at ${WIDTH} px\n`)
