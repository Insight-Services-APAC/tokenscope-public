import { chromium } from 'playwright-chromium'

const baseUrl = process.env.BASE_URL || 'http://127.0.0.1:3450'
const errors = []
let step = 'init'
let exitCode = 0

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } })
const page = await ctx.newPage()
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))

const must = async (sel, label) => {
  const el = await page.$(sel)
  if (!el || !(await el.isVisible())) throw new Error(`[${step}] missing/hidden: ${label} (${sel})`)
  return el
}
const count = async (sel) => (await page.$$(sel)).length

try {
  step = 'login'
  await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' })
  await must('[data-testid="persona-developer"]', 'developer persona button')
  await page.click('[data-testid="persona-developer"]')
  await page.waitForURL((u) => !u.toString().includes('/login'), { timeout: 20000 })
  await page.waitForSelector('[data-testid="hero-summary"]', { timeout: 20000 })

  step = 'panels'
  for (const [sel, label] of [
    ['[data-testid="hero-summary"]', 'hero'],
    ['[data-testid="project-bucket-list"]', 'project spend list'],
    ['[data-testid="recent-spend"]', 'daily spend chart'],
  ]) await must(sel, label)

  if ((await count('[data-testid^="usage-bucket-"]')) < 1) throw new Error('[panels] no project buckets')

  step = 'usage'
  await page.goto(`${baseUrl}/usage`, { waitUntil: 'networkidle' })
  await must('[data-testid="tool-table"]', 'tool table')
  await page.click('[data-testid="undecided-toggle"]')
  await page.waitForSelector('[data-testid="untagged-sessions"]', { timeout: 20000 })
  await page.click('[data-testid="activity-open"]')
  await page.waitForSelector('[data-testid="activity-card"] table', { timeout: 20000 })

  step = 'tag-open'
  const needsCount = await count('[data-testid="untagged-sessions"] [data-testid^="untagged-"]')
  if (needsCount < 1) throw new Error('no needs-tagging sessions to tag')
  await page.click('[data-testid="untagged-sessions"] [data-testid^="tag-"]')
  await must('[data-testid="tag-session-modal"]', 'tag dialog')
  await must('[data-testid="tag-project"]', 'budget select')
  await must('[data-testid="tag-activity"]', 'activity input')
  step = 'tag-save'
  const opts = await page.$$eval('[data-testid="tag-project"] option', (os) => os.map((o) => o.value).filter(Boolean))
  if (opts.length < 1) throw new Error('no project options in budget select')
  await page.selectOption('[data-testid="tag-project"]', opts[0])
  await page.click('[data-testid="tag-submit"]')
  await page.waitForSelector('[data-testid="tag-session-modal"]', { state: 'detached', timeout: 15000 })
  await page.waitForTimeout(600)
  const needsAfter = await count('[data-testid="untagged-sessions"] [data-testid^="untagged-"]')
  if (needsAfter >= needsCount) throw new Error(`tag did not remove a session (before ${needsCount}, after ${needsAfter})`)

  step = 're-tag'
  await must('[data-testid^="retag-"]', 'a recent re-tag button')
  await page.click('[data-testid^="retag-"]')
  await must('[data-testid="tag-session-modal"]', 're-tag dialog')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-testid="tag-session-modal"]', { state: 'detached', timeout: 5000 })

  step = 'nav'
  if (!(await page.$('a[href="/"]'))) throw new Error('Home nav link missing')

  if (errors.length) throw new Error(`console errors:\n  ${errors.join('\n  ')}`)
  console.warn('homepage-traversal: PASS — login, panels, My usage lists, tag+save, re-tag+escape, no console errors')
} catch (err) {
  console.error('homepage-traversal: FAIL —', err instanceof Error ? err.message : err)
  if (errors.length) console.error('console errors:\n  ' + errors.join('\n  '))
  exitCode = 1
} finally {
  await ctx.close()
  await browser.close()
  process.exit(exitCode)
}
