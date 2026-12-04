import { chromium } from 'playwright'
import postgres from 'postgres'
import { mkdirSync, writeFileSync } from 'node:fs'

const APP = process.env.APP ?? 'http://localhost:3450'
const DB = process.env.DATABASE_URL ?? 'postgresql://tokenscope:tokenscope@postgres:5432/tokenscope_visual'
const OUT = 'tmp/cc-figure-audit'
const EPS = 0.011

const num = (s) => (s == null ? null : Number(String(s).replace(/[$,]/g, '')))

async function signIn(page, persona) {
  await page.goto(`${APP}/login`, { waitUntil: 'domcontentloaded', timeout: 90000 })
  await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {})
  await page.waitForTimeout(2500)
  const btn = page.getByText(`Sign in as ${persona}`, { exact: false }).first()
  await btn.waitFor({ state: 'visible', timeout: 60000 })
  await btn.click()
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 90000 })
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const sql = postgres(DB, { infer: true })
  const browser = await chromium.launch({
    executablePath: process.env.CH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const findings = []
  const checked = []
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 2800 } })
  const page = await ctx.newPage()

  const cmp = (label, rendered, expected, eps = EPS, kind = 'db') => {
    checked.push({ label, rendered, expected, kind })
    if (rendered == null) return findings.push({ rule: 'FIGURE-NOT-FOUND', label })
    if (Math.abs(rendered - expected) > eps) {
      findings.push({ rule: 'FIGURE-MISMATCH', label, rendered, expected, delta: +(rendered - expected).toFixed(6) })
    }
  }

  try {
    await signIn(page, 'Business Unit owner')
    await page.goto(`${APP}/reporting?scope=cost-centre`, { waitUntil: 'domcontentloaded', timeout: 90000 })
    await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {})
    await page.waitForTimeout(4000)

    const ccId = new URL(page.url()).searchParams.get('cc')
    if (!ccId) throw new Error('no ?cc= on the landed URL — cannot clamp the query to the rendered centre')

    const text = (await page.evaluate(() => document.body.innerText || '')).replace(/\s+/g, ' ')
    writeFileSync(`${OUT}/page.txt`, text)

    const mMonth = /([A-Z][a-z]+ \d{4}) \$/.exec(text)
    const monthName = mMonth?.[1]
    if (!monthName) throw new Error('could not read the month band')
    const start = new Date(`${monthName} 1 UTC`)
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
    const [from, to] = [start.toISOString(), end.toISOString()]

    const [{ burn }] = await sql`
      SELECT COALESCE(SUM(u.cost_usd), 0)::float8 AS burn
      FROM v_resolved_usage u
      WHERE u.cost_owning_unit_id = ${ccId}::uuid
        AND u.ts_event >= ${from}::timestamptz AND u.ts_event < ${to}::timestamptz`
    cmp('band total (§A burn)', num(/([A-Z][a-z]+ \d{4}) (\$[\d,.]+)/.exec(text)?.[2]), burn)
    cmp('ATTRIBUTED USAGE tile', num(/ATTRIBUTED USAGE (\$[\d,.]+)/.exec(text)?.[1]), burn)
    cmp('BURN (drill)', num(/BURN (\$[\d,.]+)/.exec(text)?.[1]), burn)

    const [{ people }] = await sql`
      SELECT COUNT(*)::int AS people FROM (
        SELECT u.teammate_id FROM v_resolved_usage u
        WHERE u.cost_owning_unit_id = ${ccId}::uuid
          AND u.ts_event >= ${from}::timestamptz AND u.ts_event < ${to}::timestamptz
        GROUP BY u.teammate_id HAVING SUM(u.cost_usd) > 0) t`
    cmp('ACTIVE PEOPLE tile', num(/ACTIVE PEOPLE (\d+)/.exec(text)?.[1]), people, 0)

    //
    const segs = await page.$$eval('[data-testid^="budget-coverage-seg-"]', (els) =>
      els.map((e) => Number(e.getAttribute('data-usd'))),
    )
    if (segs.length === 4) cmp('budget-coverage segments Σ', segs.reduce((a, b) => a + b, 0), burn)
    else findings.push({ rule: 'FIGURE-NOT-FOUND', label: `budget-coverage segments (found ${segs.length}/4)` })

    //
    const cells = await page.$$eval(
      '[data-testid="cc-hero-people"] [data-testid="drivers-sumback"] td',
      (tds) => tds.map((td) => td.textContent.trim()),
    )
    if (cells.length >= 3) cmp('People hero Σ == its base', num(cells.at(-2)), num(cells.at(-1).replace('/', '')), EPS, 'self')
    else findings.push({ rule: 'FIGURE-NOT-FOUND', label: `People hero sum-back (${cells.length} cells)` })

    const mBand = /(\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2}) rolling/.exec(text)
    if (mBand) {
      const [{ rolling }] = await sql`
        SELECT COALESCE(SUM(u.cost_usd), 0)::float8 AS rolling
        FROM v_resolved_usage u
        WHERE u.cost_owning_unit_id = ${ccId}::uuid
          AND u.ts_event >= ${mBand[1]}::date AND u.ts_event < (${mBand[2]}::date + 1)`
      const peak = num(/Peak day: [\d-]+ · (\$[\d,.]+)/.exec(text)?.[1])
      const [{ maxday }] = await sql`
        SELECT COALESCE(MAX(d), 0)::float8 AS maxday FROM (
          SELECT SUM(u.cost_usd) AS d FROM v_resolved_usage u
          WHERE u.cost_owning_unit_id = ${ccId}::uuid
            AND u.ts_event >= ${mBand[1]}::date AND u.ts_event < (${mBand[2]}::date + 1)
          GROUP BY date_trunc('day', u.ts_event)) x`
      if (peak != null) cmp('Spend trend peak day', peak, maxday)
      checked.push({ label: 'rolling-window Σ (context)', rendered: null, expected: rolling })
    }
  } finally {
    await ctx.close()
    await browser.close()
    await sql.end()
  }

  writeFileSync(`${OUT}/report.json`, JSON.stringify({ checked, findings }, null, 2))
  const dbChecks = checked.filter((c) => c.kind === 'db' && c.rendered != null)
  const selfChecks = checked.filter((c) => c.kind === 'self' && c.rendered != null)
  console.log(
    `cc-figure-audit -> ${dbChecks.length} figure(s) verified against the DATABASE, ` +
      `${selfChecks.length} self-consistency, ${findings.length} finding(s)`,
  )
  for (const c of dbChecks) console.log(`    db    ${c.label.padEnd(34)} page=${c.rendered}  db=${Number(c.expected).toFixed(2)}`)
  for (const c of selfChecks) console.log(`    self  ${c.label.padEnd(34)} ${c.rendered} vs ${c.expected}`)
  for (const f of findings) console.log('   !!', JSON.stringify(f))
  process.exit(findings.length ? 1 : 0)
}

await main()
