import { test, expect, type Page } from '@playwright/test'
import postgres from 'postgres'
import { baseUrl } from './helpers'
import { emitSessionForAssignment, rollUp } from './journey-emit'
import { DEMO_PERSONAS } from '../../shared/auth/roles'

const DEVELOPER_EMAIL = DEMO_PERSONAS.find((p) => p.key === 'developer')!.email

async function devSignIn(page: Page, persona: 'developer' | 'manager' | 'admin' | 'finance') {
  const res = await page.request.post(`${baseUrl}/api/v1/auth/dev-login`, {
    data: { persona },
    headers: { origin: baseUrl, referer: `${baseUrl}/login` },
  })
  if (!res.ok()) throw new Error(`dev-login(${persona}) failed: ${res.status()} ${await res.text()}`)
}

function usd(text: string | null): number {
  if (!text) return NaN
  const m = text.replace(/,/g, '').match(/-?\d+(\.\d+)?/)
  return m ? Number(m[0]) : NaN
}

async function resolveProjectFor(email: string): Promise<string> {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('reporting-pipeline: DATABASE_URL not set')
  const client = postgres(url, { max: 1, idle_timeout: 5 })
  try {
    const rows = await client<{ code: string }[]>`
      SELECT p.code
        FROM project_assignment pa
        JOIN teammate t ON t.id = pa.teammate_id
        JOIN project p ON p.id = pa.project_id
       WHERE t.email = ${email}
         AND pa.effective @> now()
       ORDER BY p.code
       LIMIT 1
    `
    const row = rows[0]
    if (!row) {
      throw new Error(
        `reporting-pipeline: ${email} is a member of no project. The joiner spills a ` +
          'non-member tag to unallocated, so emitting against one would assert the wrong thing.',
      )
    }
    return row.code
  } finally {
    await client.end({ timeout: 5 })
  }
}

interface RegionKpis {
  genuineUsd: number
  chargeableUsd: number
  settledDay: string
}

async function readRegionKpis(page: Page): Promise<RegionKpis> {
  // why(invariant): the seed's spend is in every region the admin can read, not in the one a platform admin opens on.
  const res = await page.request.get(`${baseUrl}/api/v1/reports/region?region=all`)
  const cc = res.headers()['cache-control'] ?? ''
  const maxAge = Number(/max-age=(\d+)/.exec(cc)?.[1] ?? 0)
  if (maxAge > 0) {
    throw new Error(
      `reporting responses are cached (cache-control: "${cc}"). This spec mutates data and then ` +
        're-reads a report, so a cached answer silently asserts the PRE-mutation state. Set ' +
        'TOKENSCOPE_REPORT_CACHE_TTL_MS=0 — and check no STALE dev server is holding the port, ' +
        'which is how this was missed for hours.',
    )
  }
  if (!res.ok()) throw new Error(`region report failed: ${res.status()} ${await res.text()}`)
  const body = (await res.json()) as {
    kpis?: Record<string, number>
    meta?: { asOfDate?: string | null; settledThrough?: string | null }
  }
  const kpis = body.kpis ?? {}
  const settledDay = body.meta?.settledThrough ?? body.meta?.asOfDate ?? null
  if (!settledDay) {
    throw new Error(
      'region report returned neither meta.settledThrough nor meta.asOfDate — cannot choose a ' +
        'settled day to emit into, and guessing one is how this spec previously lied to itself.',
    )
  }
  return {
    genuineUsd: Number(kpis.genuineUsd ?? NaN),
    chargeableUsd: Number(kpis.chargeableUsd ?? NaN),
    settledDay,
  }
}

test.describe('Pipeline — emitted spend reaches personal usage and reporting', () => {
  test('emission → joiner → personal usage → §A attributed, and NOT §B billed', async ({ page }) => {
    test.setTimeout(180_000)

    const projectCode = await resolveProjectFor(DEVELOPER_EMAIL)

    await rollUp()
    await devSignIn(page, 'admin')
    const before = await readRegionKpis(page)
    expect(Number.isNaN(before.genuineUsd), '§A genuineUsd must be a number').toBe(false)
    expect(Number.isNaN(before.chargeableUsd), '§B chargeableUsd must be a number').toBe(false)

    const settledDay = new Date(`${before.settledDay}T12:00:00.000Z`)
    settledDay.setUTCDate(settledDay.getUTCDate() - 1)
    const emitted = await emitSessionForAssignment({
      teammateEmail: DEVELOPER_EMAIL,
      projectCode,
      at: settledDay,
    })
    expect(emitted.spansEmitted, 'spans must reach the OTel source').toBeGreaterThan(0)
    expect(
      emitted.attributionRowsWritten,
      'the read joiner must bind the spans to the attested identity and write attribution_record — ' +
        'zero here means the emission was accepted and then silently dropped, which is the ' +
        'attribution-stop class this product exists to detect',
    ).toBeGreaterThan(0)

    await devSignIn(page, 'developer')
    await page.goto(baseUrl)
    await page.waitForLoadState('networkidle')
    const heroFigure = page.locator('[data-mtd-scalar="usage"]')
    await expect(heroFigure).toBeVisible()
    expect(
      usd(await heroFigure.textContent()),
      'the personal hero must show attributed spend after an emission',
    ).toBeGreaterThan(0)

    await devSignIn(page, 'admin')
    const after = await readRegionKpis(page)

    expect(
      after.genuineUsd - before.genuineUsd,
      `§A attributed (genuineUsd) must grow by the emitted $42 ` +
        `(before ${before.genuineUsd}, after ${after.genuineUsd})`,
    ).toBeCloseTo(42, 1)

    expect(
      after.chargeableUsd,
      'OTel-observed spend must NEVER enter §B chargeback: the billed lane is derived from the ' +
        'API lane alone (provider-billing-attribution-model.md). A move here is money ' +
        'cross-charged to a cost centre on the strength of telemetry.',
    ).toBeCloseTo(before.chargeableUsd, 1)

    for (const lane of ['usage', 'chargeback'] as const) {
      await page.goto(`${baseUrl}/reporting?scope=region&lane=${lane}`)
      await page.waitForLoadState('networkidle')
      await expect(page.getByTestId('lane-toggle')).toBeVisible()
      await expect(page.getByTestId(`lane-${lane}`)).toHaveAttribute('aria-pressed', 'true')
    }
  })
})
