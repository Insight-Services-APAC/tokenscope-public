import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { join, resolve, extname, normalize } from 'node:path'
import { chromium } from 'playwright-chromium'
import { buildJobs, DEFAULT_STATES, DEFAULT_WIDTHS } from './parity-jobs.mjs'

const OUT = process.env.PARITY_OUT ?? '/tmp/parity'
const APP = process.env.APP_BASE ?? 'http://localhost:3450'
const PROTO_PORT = Number(process.env.PROTO_PORT ?? 8899)
const PROTO2_PORT = Number(process.env.PROTO2_PORT ?? 8898)
const PERSONA = process.env.PARITY_PERSONA ?? 'Global finance'
const TIMEOUT_S = Number(process.env.PARITY_TIMEOUT ?? 60)

const nums = (v, fallback) =>
  v ? v.split(/[\s,]+/).filter(Boolean).map(Number) : fallback
const words = (v, fallback) => (v ? v.split(/[\s,]+/).filter(Boolean) : fallback)

const scopes = process.argv.slice(2)
const SCOPES = scopes.length ? scopes : ['region', 'cost-centres', 'finance']

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }

async function serveDirIfFree(dir, port) {
  const alive = await fetch(`http://localhost:${port}/prototype.html`, {
    signal: AbortSignal.timeout(2000),
  })
    .then((r) => r.ok)
    .catch(() => false)
  return alive ? null : serveDir(dir, port)
}

function serveDir(dir, port) {
  const root = resolve(dir)
  const server = createServer(async (req, res) => {
    const rel = normalize(decodeURIComponent((req.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '')
    const file = join(root, rel === '/' ? 'prototype.html' : rel)
    if (!file.startsWith(root)) {
      res.writeHead(403).end()
      return
    }
    try {
      await stat(file)
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
      createReadStream(file).pipe(res)
    } catch {
      res.writeHead(404).end()
    }
  })
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok(server)))
}

async function settle(page) {
  for (let i = 0; i < TIMEOUT_S; i++) {
    const ready = await page
      .evaluate(
        () =>
          !document.querySelector('[data-testid="report-skeleton"]') &&
          /\$[0-9]/.test(document.body.innerText),
      )
      .catch(() => false)
    if (ready) return true
    await page.waitForTimeout(1000)
  }
  return false
}

async function main() {
  await mkdir(OUT, { recursive: true })
  const servers = [
    await serveDirIfFree('docs/design/reporting-consolidation', PROTO_PORT),
    await serveDirIfFree('docs/design/developer-pages-consolidation', PROTO2_PORT),
  ].filter(Boolean)

  const browser = await chromium.launch({ args: ['--no-sandbox'] })
  const context = await browser.newContext({ viewport: { width: 1600, height: 1200 } })
  const page = await context.newPage()

  const today = new Date().toISOString().slice(0, 10)

  const jobs = buildJobs({
    scopes: SCOPES,
    today,
    appBase: APP,
    protoBase: `http://localhost:${PROTO_PORT}`,
    proto2Base: `http://localhost:${PROTO2_PORT}`,
    widths: nums(process.env.PARITY_WIDTHS, DEFAULT_WIDTHS),
    states: words(process.env.PARITY_STATES, DEFAULT_STATES),
    projectCode: process.env.PARITY_PROJECT ?? 'tokenscope-public',
    teammateId: process.env.PARITY_TEAMMATE || undefined,
    drillSrc: process.env.PARITY_SRC ?? 'across',
    protoViewer: process.env.PARITY_PROTO_VIEWER || undefined,
    clockMid: process.env.PARITY_CLOCK_MID || undefined,
  })

  await page.goto(`${APP}/reporting`, { waitUntil: 'domcontentloaded' }).catch(() => {})
  const persona = page.locator(`text=Sign in as ${PERSONA}`).first()
  const needsLogin = await persona
    .waitFor({ timeout: 15_000 })
    .then(() => true)
    .catch(() => false)
  if (needsLogin) {
    await page.waitForLoadState('networkidle').catch(() => {})
    await page.waitForTimeout(1500)
    await persona.click()
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30_000 }).catch(() => {})
  }
  if (/\/login/.test(page.url())) {
    console.error(
      `  !! sign-in as "${PERSONA}" did not take — every app shot would be the login page.\n` +
        '     Check the dev server: NUXT_OIDC_AUTH_DEV_MODE=true and a high-entropy\n' +
        '     NUXT_SESSION_SECRET (openssl rand -base64 48).',
    )
    await browser.close()
    for (const s of servers) s.close()
    process.exit(1)
  }

  let failures = 0
  for (const job of jobs) {
    if (job.skipped) {
      console.warn(`  !! ${job.file} skipped — ${job.skipped}`)
      continue
    }
    await page.setViewportSize({ width: job.width, height: 1200 })
    await page.goto(job.url, { waitUntil: 'domcontentloaded' }).catch(() => {})
    if (job.settle) {
      const ok = await settle(page)
      if (!ok) {
        failures++
        console.warn(`  !! ${job.file} still loading after ${TIMEOUT_S}s — may be a skeleton`)
      }
    }
    await page.screenshot({ path: join(OUT, job.file), fullPage: true })
    console.log(`  ${join(OUT, job.file)}`)
  }

  await browser.close()
  for (const s of servers) s.close()
  if (failures) console.warn(`\n${failures} shot(s) may not have settled — read them before trusting.`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
