import { chromium } from 'playwright'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'

const APP = process.env.APP_BASE ?? 'http://localhost:3450'
const OUT = process.env.PARITY_OUT ?? 'tmp/coverage-walk'
const EXPECT = 'tmp/coverage-expect.json'

const PAGES = [
  ['home', '/'],
  ['usage', '/usage'],
  ['projects', '/projects'],
  ['region', '/reporting'],
  ['cost-centres', '/reporting?scope=cost-centre'],
  ['finance', '/reporting?scope=finance'],
]

const RULES = [
  {
    id: 'OVER-EMISSION-AS-ERROR',
    why: 'OTel above the API bill is a real state, not a fault — never phrase it as an error',
    test: (t) => /(negative|invalid|impossible|error).{0,40}(delta|reconcil|attribut)/i.test(t)
      || /(delta|variance).{0,30}(cannot be|should not be) (negative|below)/i.test(t),
  },
  {
    id: 'API-ONLY-DAY-AS-NO-SPEND',
    why: 'a day with provider spend but no telemetry must not read as a day with no spend',
    test: (t) => /no (usage|spend|activity) (recorded|in this|for this) (window|period|month)(?!\s+carries)/i.test(t)
      && /provider-recorded day/i.test(t),
  },
  {
    id: 'IDENTITY-PRESENTED-AS-TWO-PEOPLE',
    why: 'a second disclosed identity is the same person — never a second row in a per-person total',
    test: (t) => /cov\.dual\.personal@gmail\.com/i.test(t),
  },
  {
    id: 'ABSENCE-AS-ZERO',
    why: 'a missing lane or dimension must never render as $0.00 / "no spend"',
    test: (t) => /\$0\.00\s*(per lane|cache|input|output)/i.test(t),
  },
  {
    id: 'LANE-ABSENCE-CALLED-SPEND-ABSENCE',
    why: 'an absent DIMENSION must not be reported as absent SPEND',
    test: (t) => /no (anthropic|claude|provider|copilot) spend/i.test(t),
  },
  {
    id: 'CARD-ALL-REMAINDER',
    why: 'a band card where 100% is unbanded delivers nothing its title promises',
    test: (t) => /not banded/i.test(t) && !/0–200k|200k\+|standard window/i.test(t),
  },
  {
    id: 'NOTE-MODEL-AXIS-EMPTY-THIS-WINDOW',
    why: 'INFO only — true copy; the window genuinely has no modelled rows',
    test: (t) => /no spend in this period carries a model name/i.test(t),
    info: true,
  },
  {
    id: 'ZERO-SESSIONS-BUT-FULL-SURFACE',
    why: 'a card must not report 0 sessions beside a 100% surface mix',
    test: (t) => /\b0 sessions\b/i.test(t) && /100%/.test(t),
  },
  {
    id: 'VENDOR-ALL-OTHER',
    why: 'a vendor split of 100% "Other" means the classifier failed, not the data',
    test: (t) => /other\s+\$[\d,.]+\s*·\s*100%/i.test(t),
  },
  {
    id: 'EMPTY-STATE-UNNAMED-OR-PROMISSORY',
    why: 'an empty state must name its subject and say WHY, not promise arrival',
    test: (t) =>
      /\bthis cost centre and month yet\b/i.test(t) ||
      /\b(?:will|'ll|shall|should|soon)\b[^.!?]{0,40}\b(?:appear|show up|land) here\b/i.test(t) ||
      /\bcheck back\b/i.test(t),
  },
  {
    id: 'SPARK-FLOOR-TEXT',
    why: 'the month spark must span the month, never say "not enough days yet"',
    test: (t) => /not enough days yet/i.test(t),
  },
]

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
  mkdirSync(`${OUT}/text`, { recursive: true })
  const expect = existsSync(EXPECT) ? JSON.parse(readFileSync(EXPECT, 'utf8')) : { expectations: [] }
  const personas = process.env.PERSONAS?.split(',') ?? ['Developer', 'Business Unit owner', 'Region admin', 'Global finance', 'Manager']
  const browser = await chromium.launch({
    executablePath: process.env.CH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const findings = []

  for (const persona of personas) {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 2400 } })
    const page = await ctx.newPage()
    try {
      await signIn(page, persona)
    } catch (e) {
      findings.push({ persona, page: 'LOGIN', rule: 'SIGN-IN-FAILED', detail: String(e).slice(0, 90) })
      await ctx.close()
      continue
    }
    for (const [name, path] of PAGES) {
      const slug = `${persona.replace(/\s+/g, '-').toLowerCase()}__${name}`
      try {
        await page.goto(`${APP}${path}`, { waitUntil: 'domcontentloaded', timeout: 90000 })
        await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {})
        await page.waitForTimeout(2600)
        await page.screenshot({ path: `${OUT}/${slug}.png`, fullPage: true })
        const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
        writeFileSync(`${OUT}/text/${slug}.txt`, text)
        for (const r of RULES) {
          if (r.test(text)) findings.push({ persona, page: name, rule: r.id, why: r.why, shot: `${slug}.png` })
        }
        if (text.length < 400) {
          findings.push({ persona, page: name, rule: 'NEARLY-BLANK', why: `only ${text.length} chars rendered`, shot: `${slug}.png` })
        }
      } catch (e) {
        findings.push({ persona, page: name, rule: 'PAGE-ERROR', detail: String(e).slice(0, 90) })
      }
    }
    await ctx.close()
  }
  await browser.close()

  writeFileSync(`${OUT}/findings.json`, JSON.stringify({ findings, expectations: expect.expectations }, null, 1))
  const byRule = new Map()
  for (const f of findings) byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1)
  console.warn(`coverage-walk: ${personas.length} personas x ${PAGES.length} pages -> ${findings.length} findings`)
  for (const [rule, n] of [...byRule].sort((a, b) => b[1] - a[1])) {
    const why = RULES.find((r) => r.id === rule)?.why ?? ''
    console.warn(`  ${String(n).padStart(3)}  ${rule.padEnd(34)} ${why}`)
  }
  console.warn(`  shots + findings.json + text/ (what the rules read) -> ${OUT}/`)
  const defects = findings.filter((f) => !RULES.find((r) => r.id === f.rule)?.info)
  console.warn(`  ${defects.length} defect(s), ${findings.length - defects.length} informational`)
  process.exitCode = defects.length ? 1 : 0
}

void main()
