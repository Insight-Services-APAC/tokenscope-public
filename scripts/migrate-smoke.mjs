import { chromium } from 'playwright'
import postgres from 'postgres'
import { mkdirSync, writeFileSync } from 'node:fs'

const APP = process.env.APP ?? 'http://localhost:3450'
const DB = process.env.DATABASE_URL ?? 'postgresql://tokenscope:tokenscope@localhost:5432/tokenscope_visual'
const OUT = 'tmp/migrate-smoke'

const findings = []
const steps = []
const ok = (label, detail = '') => steps.push(`  ok   ${label}${detail ? ' — ' + detail : ''}`)
const bad = (rule, label, detail) => {
  findings.push({ rule, label, detail })
  steps.push(`  !!   ${label} — ${detail}`)
}
const num = (s) => (s == null ? null : Number(String(s).replace(/[$,]/g, '')))

async function signIn(page, persona) {
  await page.goto(`${APP}/login`, { waitUntil: 'domcontentloaded', timeout: 90000 })
  await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {})
  await page.waitForTimeout(2000)
  const btn = page.getByText(`Sign in as ${persona}`, { exact: false }).first()
  await btn.waitFor({ state: 'visible', timeout: 60000 })
  await btn.click()
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 90000 })
}

async function dbBurnFor(sql, buId) {
  const [{ burn }] = await sql`
    SELECT COALESCE(SUM(u.cost_usd), 0)::float8 AS burn
      FROM v_resolved_usage u
     WHERE u.cost_owning_unit_id = ${buId}::uuid
       AND u.ts_event >= date_trunc('month', now() AT TIME ZONE 'UTC')
       AND u.ts_event <  date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month'`
  return burn
}

async function readBurn(page, ccId) {
  await page.goto(`${APP}/reporting?scope=cost-centre&cc=${ccId}`, {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  })
  await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {})
  await page.waitForTimeout(3500)
  const text = (await page.evaluate(() => document.body.innerText || '')).replace(/\s+/g, ' ')
  return { burn: num(/BURN (\$[\d,.]+)/.exec(text)?.[1]), text }
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const sql = postgres(DB, { infer: true })
  const browser = await chromium.launch({
    executablePath: process.env.CH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 2400 },
    extraHTTPHeaders: { 'Cache-Control': 'no-cache' },
  })
  const page = await ctx.newPage()

  try {
    const [{ id: buFrom }] = await sql`
      SELECT id::text AS id FROM org_unit WHERE code = 'apac-aiad' LIMIT 1`
    const [{ id: buTo }] = await sql`
      SELECT id::text AS id FROM org_unit WHERE code = 'apac-cto' LIMIT 1`
    const [proj] = await sql`
      SELECT p.id::text AS id, p.code
        FROM project p
        JOIN attribution_record ar ON ar.project_id = p.id
        JOIN org_unit ou ON ou.id = ${buTo}::uuid
       WHERE p.region_id = ou.region_id
       GROUP BY p.id, p.code
       HAVING SUM(ar.cost_usd) > 0
       ORDER BY SUM(ar.cost_usd) DESC LIMIT 1`
    if (!proj) throw new Error('no project with spend in the target region — reseed the visual estate')

    await sql`UPDATE attribution_record SET cost_owning_unit_id = ${buFrom}::uuid
               WHERE project_id = ${proj.id}::uuid`
    await sql`UPDATE project SET cost_owning_unit_id = ${buTo}::uuid WHERE id = ${proj.id}::uuid`
    ok('staged the Dev shape', `project ${proj.code} homed to CTO, its usage still stamped AI Apps & Data`)

    await signIn(page, 'Global finance')

    let before = await readBurn(page, buTo)
    for (let i = 0; i < 8 && Math.abs((before.burn ?? -1) - (await dbBurnFor(sql, buTo))) > 0.011; i++) {
      await page.waitForTimeout(10_000)
      before = await readBurn(page, buTo)
    }
    writeFileSync(`${OUT}/before.txt`, before.text)
    await page.screenshot({ path: `${OUT}/before.png`, fullPage: true })
    ok('read the BU page BEFORE', `burn = ${before.burn == null ? 'absent' : '$' + before.burn}`)

    const preview = await page.evaluate(
      async ([id, to]) => {
        const r = await fetch(`/api/v1/admin/projects/${id}/migrate-preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ to_cost_owning_unit_id: to, range: { from: 'all', confirm_unbounded: true } }),
        })
        return { status: r.status, body: await r.json().catch(() => null) }
      },
      [proj.id, buTo],
    )
    if (preview.status !== 200) bad('PREVIEW-FAILED', 'migrate preview', `HTTP ${preview.status}`)
    else ok('previewed', `${preview.body.totalRows} rows · $${Number(preview.body.totalUsd).toFixed(2)}`)

    const applied = await page.evaluate(
      async ([id, to, token]) => {
        const r = await fetch(`/api/v1/admin/projects/${id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            cost_owning_unit_id: to,
            migrate_spend: { from: 'all', confirm_unbounded: true },
            migrate_expect_token: token,
          }),
        })
        return { status: r.status, body: await r.json().catch(() => null) }
      },
      [proj.id, buTo, preview.body?.token],
    )
    if (applied.status !== 200) bad('APPLY-FAILED', 'migrate apply', `HTTP ${applied.status}`)
    else ok('applied', `${applied.body?.migrated?.rows_updated} row(s) moved`)

    const after = await readBurn(page, buTo)
    writeFileSync(`${OUT}/after.txt`, after.text)
    await page.screenshot({ path: `${OUT}/after.png`, fullPage: true })
    ok('read the BU page AFTER', `burn = ${after.burn == null ? 'absent' : '$' + after.burn}`)

    const dbBurn = await dbBurnFor(sql, buTo)
    if (after.burn != null && Math.abs(after.burn - dbBurn) > 0.011) {
      bad('PAGE-DISAGREES-WITH-DB', 'rendered burn vs the ledger', `page ${after.burn}, db ${dbBurn.toFixed(2)}`)
    } else ok('page agrees with the ledger', `$${dbBurn.toFixed(2)}`)

    const moved = (after.burn ?? 0) - (before.burn ?? 0)
    if (moved <= 0) {
      bad('PAGE-DID-NOT-MOVE', 'BU burn after migrate', `before ${before.burn}, after ${after.burn}`)
    } else {
      ok('the BU page changed because of the migrate', `+$${moved.toFixed(2)}`)
    }

    const [audit] = await sql`
      SELECT payload FROM audit_event
       WHERE event_type = 'project-updated' AND payload ? 'migrate_spend'
       ORDER BY ts_recorded DESC LIMIT 1`
    if (!audit) bad('NO-AUDIT', 'audit row', 'no project-updated row carrying migrate_spend')
    else {
      const m = audit.payload.migrate_spend
      const sources = m.from_cost_owning_units ?? []
      if (!sources.length) bad('AUDIT-INCOMPLETE', 'audit row', 'no source BU recorded')
      else if (m.usd_moved == null) bad('AUDIT-INCOMPLETE', 'audit row', 'no measured dollars recorded')
      else {
        const sumSources = sources.reduce((a, x) => a + Number(x.usd), 0)
        if (Math.abs(sumSources - Number(m.usd_planned)) > 0.011) {
          bad('AUDIT-INCONSISTENT', 'audit row', `sources sum $${sumSources.toFixed(2)} vs planned $${m.usd_planned}`)
        } else {
          ok(
            'audited',
            `${m.rows_updated} rows · $${Number(m.usd_moved).toFixed(2)} moved · ${sources.length} source BU(s)`,
          )
        }
      }
    }

    if (/cost centre/i.test(after.text)) {
      const hits = [...after.text.matchAll(/.{40}cost centre.{30}/gi)].map((x) => x[0])
      bad('OLD-VOCABULARY', 'rendered page still says "cost centre"', hits.slice(0, 3).join(' | '))
    } else ok('vocabulary', 'no "cost centre" on the rendered BU page')
  } finally {
    await ctx.close()
    await browser.close()
    await sql.end()
  }

  console.log('migrate-smoke:')
  for (const s of steps) console.log(s)
  console.log(`  -> ${findings.length} finding(s); artefacts in ${OUT}/`)
  writeFileSync(`${OUT}/report.json`, JSON.stringify({ steps, findings }, null, 2))
  process.exit(findings.length ? 1 : 0)
}

await main()
