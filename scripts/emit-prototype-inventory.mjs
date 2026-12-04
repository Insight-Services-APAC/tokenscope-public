import { chromium } from 'playwright'
import { readFileSync, writeFileSync, existsSync, globSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROTOTYPE = resolve(ROOT, 'docs/design/reporting-consolidation/prototype.html')
const OUT_JSON = resolve(ROOT, 'docs/design/reporting-consolidation/inventory.json')

const LANES = ['attributed', 'billed']

function chromiumPath() {
  if (process.env.CH) return process.env.CH
  const home = process.env.HOME ?? ''
  for (const p of globSync(`${home}/.cache/ms-playwright/chromium-*/chrome-linux*/chrome`)) return p
  return undefined
}

function readSurfaces() {
  const MONTH =
    /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/
  const norm = (t) => (MONTH.test(t) ? '{month} {year}' : t)
  const txt = (el) => norm((el.textContent || '').replace(/\s+/g, ' ').trim())
  const out = []
  for (const el of document.querySelectorAll('#app .band > .bh > .bw')) {
    out.push({ kind: 'band', title: txt(el) })
  }
  for (const el of document.querySelectorAll('#app .card > .h3')) {
    out.push({ kind: 'card', title: txt(el) })
  }
  for (const el of document.querySelectorAll('#app .kpi > .eb')) {
    out.push({ kind: 'kpi', title: txt(el) })
  }
  return out
}

async function emit() {
  if (!existsSync(PROTOTYPE)) throw new Error(`prototype not found: ${PROTOTYPE}`)
  const browser = await chromium.launch({ executablePath: chromiumPath() })
  try {
    const page = await browser.newPage()
    await page.goto(`file://${PROTOTYPE}`)
    await page.waitForSelector('#app .band, #app .card', { timeout: 15_000 })

    const scopes = await page.$$eval('#role option', (os) =>
      os.map((o) => ({ value: o.value, label: (o.textContent || '').replace(/\s+/g, ' ').trim() })),
    )
    if (!scopes.length) throw new Error('no scope options found — the prototype shell changed')

    const inventory = { source: 'docs/design/reporting-consolidation/prototype.html', scopes: {} }

    const states = await page.$$eval('.bar .seg .btn[data-st]', (bs) => bs.map((b) => b.getAttribute('data-st')))
    if (!states.length) throw new Error('no data-state buttons found — the prototype shell changed')

    for (const scope of scopes) {
      const drawn = new Map()
      for (const st of states) {
        await page.click(`.bar .seg .btn[data-st="${st}"]`)
        await page.selectOption('#role', scope.value)
        await page.waitForTimeout(50)
        for (const lane of LANES) {
          const laneEl = await page.$(`.lens span[data-lane="${lane}"]`)
          if (laneEl) {
            await laneEl.click()
            await page.waitForTimeout(50)
          }
          for (const s of await page.evaluate(readSurfaces)) {
            const key = `${s.kind}:${s.title}`
            if (!drawn.has(key))
              drawn.set(key, { kind: s.kind, title: s.title, lanes: new Set(), states: new Set(), pairs: new Set() })
            drawn.get(key).lanes.add(lane)
            drawn.get(key).states.add(st)
            drawn.get(key).pairs.add(`${st}|${lane}`)
          }
        }
      }
      const surfaces = [...drawn.values()].map((s) => ({
        kind: s.kind,
        title: s.title,
        lanes: LANES.filter((l) => s.lanes.has(l)),
        states: states.filter((k) => s.states.has(k)),
        always: s.pairs.size === states.length * LANES.length,
      }))
      inventory.scopes[scope.value] = { label: scope.label, surfaces }
    }
    return inventory
  } finally {
    await browser.close()
  }
}

if (!existsSync(PROTOTYPE) && !existsSync(OUT_JSON)) {
  console.log(
    'prototype inventory: docs/design/reporting-consolidation is absent — this tree does not carry the prototype (the public mirror drops it). Nothing to check.',
  )
  process.exit(0)
}

const inventory = await emit()
const serialised = JSON.stringify(inventory, null, 2) + '\n'

if (process.argv.includes('--check')) {
  const current = existsSync(OUT_JSON) ? readFileSync(OUT_JSON, 'utf8') : ''
  if (current !== serialised) {
    console.error(
      'prototype inventory is STALE.\n' +
        'The approved prototype draws a different set of surfaces than inventory.json records.\n' +
        'Run: node scripts/emit-prototype-inventory.mjs\n' +
        'Then answer the parity gate for anything newly added or removed.',
    )
    process.exit(1)
  }
  console.log('prototype inventory is current.')
} else {
  writeFileSync(OUT_JSON, serialised)
  const counts = Object.entries(inventory.scopes)
    .map(([k, v]) => `${k}=${v.surfaces.length}`)
    .join(' · ')
  console.log(`wrote ${OUT_JSON}\n  ${counts}`)
}
