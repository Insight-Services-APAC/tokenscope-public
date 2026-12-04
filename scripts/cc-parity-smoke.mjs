import { chromium } from 'playwright'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'

const APP = process.env.APP ?? 'http://localhost:3450'
const OUT = 'tmp/cc-parity-smoke'
const inventory = JSON.parse(readFileSync('docs/design/reporting-consolidation/inventory.json', 'utf8'))
const parityMap = JSON.parse(readFileSync('docs/design/reporting-consolidation/parity-map.json', 'utf8'))

async function signIn(page, persona) {
  await page.goto(`${APP}/login`, { waitUntil: 'domcontentloaded', timeout: 90000 })
  await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {})
  await page.waitForTimeout(2500)
  const btn = page.getByText(`Sign in as ${persona}`, { exact: false }).first()
  await btn.waitFor({ state: 'visible', timeout: 60000 })
  await btn.click()
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 90000 })
}

const visibleText = (page) =>
  page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').trim())

const BUILT_TEXT = {
  'card:58% of company usage is on a project with a budget': 'on a project with a budget',
  'card:Projects': 'Budgets',
  'card:People': 'share of .{0,24}burn',
  'card:Unallocated spend over the soft cap': 'Unallocated spend over the soft cap',
  'card:Active developers over time': 'Active developers over time',
  'card:Spend trend': 'Spend trend',
  'card:Spend per active developer': 'Spend per active developer',
  'card:Where the AI spend goes': 'Where the AI spend goes',
  'card:Behavioural exposure': 'Behavioural exposure',
  'kpi:Attributed usage': 'ATTRIBUTED USAGE',
  'kpi:Chargeable': 'CHARGEABLE',
  'kpi:Active people': 'ACTIVE PEOPLE',
  'kpi:Median per person': 'MEDIAN PER PERSON',
  'band:Last 60 days': 'rolling . daily',
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const browser = await chromium.launch({
    executablePath: process.env.CH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const findings = []
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 2800 } })
  const page = await ctx.newPage()

  try {
    await signIn(page, 'Business Unit owner')
    await page.goto(`${APP}/reporting?scope=cost-centre`, { waitUntil: 'domcontentloaded', timeout: 90000 })
    await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {})
    await page.waitForTimeout(4000)

    for (const lane of ['usage', 'chargeback']) {
      if (lane === 'chargeback') {
        const toggle = page.getByText('Chargeback', { exact: false }).first()
        if (await toggle.isVisible().catch(() => false)) {
          await toggle.click()
          await page.waitForTimeout(3500)
        }
      }
      const shot = `${OUT}/cc-${lane}.png`
      await page.screenshot({ path: shot, fullPage: true })
      const text = await visibleText(page)
      writeFileSync(`${OUT}/cc-${lane}.txt`, text)

      for (const s of inventory.scopes.cc.surfaces.filter((x) => x.always)) {
        const entry = parityMap.cc[`${s.kind}:${s.title}`]
        if (!entry || !('built' in entry)) continue
        const laneScoped = entry.lanes
        const laneKey = lane === 'usage' ? 'attributed' : 'billed'
        if (laneScoped && !laneScoped.includes(laneKey)) continue

        const probe = BUILT_TEXT[`${s.kind}:${s.title}`]
        const raw = typeof entry.built === 'object' ? entry.built.text : null
        const testid = raw && /^[a-z0-9-]+$/i.test(raw) ? raw : null
        const present = probe
          ? new RegExp(probe, 'i').test(text)
          : testid
            ? (await page.locator(`[data-testid="${testid}"]`).count()) > 0
            : await page
                .getByText(s.title, { exact: false })
                .first()
                .isVisible()
                .catch(() => false)
        if (!present && !s.title.startsWith('{month}')) {
          findings.push({ lane, rule: 'SURFACE-NOT-VISIBLE', surface: `${s.kind}:${s.title}`, shot })
        }
      }

      if (/ends today|still filling/i.test(text)) {
        findings.push({ lane, rule: 'BAND-CLAIMS-UNSETTLED-EDGE', shot })
      }
    }

    const heroText = await page
      .locator('[data-testid="cc-band-period"]')
      .first()
      .innerText()
      .catch(() => '')
    if (!heroText) findings.push({ rule: 'HERO-BAND-ABSENT' })
    writeFileSync(`${OUT}/hero.txt`, heroText)
  } finally {
    await ctx.close()
    await browser.close()
  }

  writeFileSync(`${OUT}/findings.json`, JSON.stringify(findings, null, 2))
  console.log(`cc-parity-smoke -> ${findings.length} finding(s); artefacts in ${OUT}/`)
  for (const f of findings) console.log('   ', JSON.stringify(f))
  process.exit(findings.length ? 1 : 0)
}

await main()
