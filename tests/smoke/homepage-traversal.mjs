import { chromium } from 'playwright-chromium'

const baseUrl = process.env.BASE_URL || 'http://127.0.0.1:3450'
const errors = []
let step = 'init'
let exitCode = 0

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } })
const page = await ctx.newPage()
// why(invariant): a feature that is switched off answers 404 and the page leaves it out; every other failure counts.
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('status of 404')) errors.push(m.text()) })
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))

const must = async (sel, label) => {
  const el = await page.$(sel)
  if (!el || !(await el.isVisible())) throw new Error(`[${step}] missing/hidden: ${label} (${sel})`)
  return el
}

try {
  step = 'login'
  await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' })
  await must('[data-testid="persona-developer"]', 'developer persona button')
  await page.click('[data-testid="persona-developer"]')
  await page.waitForURL((u) => !u.toString().includes('/login'), { timeout: 20000 })
  await page.waitForSelector('[data-testid="my-budget"]', { timeout: 20000 })

  step = 'home'
  for (const [sel, label] of [
    ['[data-testid="month-compare"]', 'this month against last'],
    ['[data-testid="my-projects"]', 'my projects'],
    ['[data-testid="by-tool"]', 'by tool'],
  ]) await must(sel, label)

  step = 'usage'
  await page.goto(`${baseUrl}/usage`, { waitUntil: 'networkidle' })
  await must('[data-testid="total"]', 'the month total')
  await page.click('a[href="#my-sessions"], button:has-text("My sessions")')
  await page.waitForSelector('[data-testid="sessions-shown"]', { timeout: 20000 })

  step = 'sort'
  await page.click('[data-testid="header-sort-my-work"]')
  await page.waitForSelector('[data-testid="sort-group"]', { timeout: 20000 })
  const group = page.locator('[data-testid="sort-group"]').first()
  await group.locator('[data-testid="sort-look"]').click()
  await group.locator('[data-testid="sort-inside"]').waitFor({ timeout: 15000 })
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-testid="sort-dialog"]', { state: 'detached', timeout: 5000 })

  step = 'nav'
  if (!(await page.$('a[href="/"]'))) throw new Error('Home nav link missing')

  if (errors.length) throw new Error(`console errors:\n  ${errors.join('\n  ')}`)
  console.warn('homepage-traversal: PASS — login, Home, My usage and its sessions, Sort my work and inside a group, no console errors')
} catch (err) {
  console.error('homepage-traversal: FAIL —', err instanceof Error ? err.message : err)
  if (errors.length) console.error('console errors:\n  ' + errors.join('\n  '))
  exitCode = 1
} finally {
  await ctx.close()
  await browser.close()
  process.exit(exitCode)
}
