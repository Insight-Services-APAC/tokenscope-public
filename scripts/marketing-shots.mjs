// why(security): capture only the synthetic visual estate (docs/development/marketing-screenshots.md); the leak gate scans text, not pixels, and the public mirror cannot unpublish.
import { chromium } from 'playwright'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'

const APP = process.env.APP_BASE ?? 'http://localhost:3450'
const OUT = process.env.SHOTS_OUT ?? 'tmp/marketing-shots'

const SHOTS = [
  { name: 'developer-dashboard', persona: 'Developer', path: '/', waitFor: '#__nuxt', settleMs: 2500 },
  { name: 'my-usage', persona: 'Developer', path: '/usage', waitFor: '#__nuxt', settleMs: 2500 },
  { name: 'project', persona: 'Manager', path: `/projects/${process.env.PROJECT_CODE ?? 'FX-CPR'}`, waitFor: '#__nuxt', settleMs: 3500 },
  { name: 'reports-region', persona: 'Global finance', path: '/reporting', waitFor: '#__nuxt', settleMs: 3500 },
  { name: 'reports-finance', persona: 'Global finance', path: '/reporting?scope=finance', waitFor: '#__nuxt', settleMs: 3500 },
  { name: 'admin', persona: 'Region admin', path: '/admin', waitFor: '#__nuxt', settleMs: 2000 },
]

async function signIn(page, persona) {
  await page.goto(`${APP}/login`, { waitUntil: 'networkidle', timeout: 90000 })
  await page.waitForTimeout(600)
  const btn = page.getByText(`Sign in as ${persona}`, { exact: false }).first()
  await btn.click({ timeout: 15000 })
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 90000 })
}

const main = async () => {
  const only = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null
  const shots = only ? SHOTS.filter((s) => only.has(s.name)) : SHOTS
  mkdirSync(OUT, { recursive: true })
  for (const f of readdirSync(OUT)) {
    if (!f.endsWith('.png')) continue
    if (!only || only.has(f.replace(/\.png$/, ''))) rmSync(`${OUT}/${f}`)
  }
  const browser = await chromium.launch({
    executablePath: process.env.CH || undefined,
  })
  const failures = []
  for (const shot of shots) {
    let lastErr = null
    for (let attempt = 1; attempt <= 2; attempt++) {
    const ctx = await browser.newContext({
      viewport: { width: 1600, height: 900 },
      deviceScaleFactor: 2,
    })
    const page = await ctx.newPage()
    try {
      await signIn(page, shot.persona)
      await page.goto(`${APP}${shot.path}`, { waitUntil: 'domcontentloaded', timeout: 90000 })
      if (shot.clickFirst) {
        await page.waitForSelector(shot.clickFirst, { timeout: 30000 })
        await page.click(shot.clickFirst)
      }
      await page.waitForSelector(shot.waitFor, { timeout: 30000 })
      await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
      await page.waitForTimeout(shot.settleMs)
      if (new URL(page.url()).pathname.startsWith('/login')) {
        throw new Error('bounced to /login — session not established; refusing to shoot the login page')
      }
      await page.screenshot({ path: `${OUT}/${shot.name}.png`, fullPage: false })
      console.log(`ok  ${shot.name}  (${shot.persona} · ${shot.path})`)
      lastErr = null
    } catch (e) {
      lastErr = e
    } finally {
      await ctx.close()
    }
    if (!lastErr) break
    }
    if (lastErr) {
      failures.push({ name: shot.name, error: String(lastErr).slice(0, 200) })
      console.error(`FAIL ${shot.name}: ${String(lastErr).slice(0, 200)}`)
    }
  }
  await browser.close()
  if (failures.length) process.exit(1)
  console.log(`\n${shots.length} shots in ${OUT}`)
}

main()
