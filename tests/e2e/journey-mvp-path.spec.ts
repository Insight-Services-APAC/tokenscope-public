import { test, expect, type Page } from '@playwright/test'
import { baseUrl } from './helpers'
import { emitSessionForAssignment, resolveTeammateIds } from './journey-emit'

test.beforeEach(() => {
  test.skip(true, 'reporting cutover — rewrite this spec against /reporting (see cutover PR)')
})

async function devSignIn(page: Page, persona: 'developer' | 'manager' | 'admin' | 'finance') {
  const res = await page.request.post(`${baseUrl}/api/v1/auth/dev-login`, {
    data: { persona },
    headers: { origin: baseUrl, referer: `${baseUrl}/login` },
  })
  if (!res.ok()) {
    throw new Error(`dev-login(${persona}) failed: ${res.status()} ${await res.text()}`)
  }
}

const LEAD = 'demo-priya.iyer@example.com'
const MEMBER_2 = 'demo-jason.wu@example.com'
const MEMBER_3 = 'demo-mei.tanaka@example.com'

const CODE = `ACME-${Date.now().toString(36).toUpperCase()}`
const NAME = 'Acme Pilot'
const COU_LABEL = 'Practice Echo'

function currentMonthRange(): { from: string; to: string } {
  const now = new Date()
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) }
}

test('MVP path: create → members → per-dev split → attribute → visible to all personas', async ({
  page,
}) => {
  test.setTimeout(120_000)

  const ids = await resolveTeammateIds([LEAD, MEMBER_2, MEMBER_3])
  const { from, to } = currentMonthRange()

  await devSignIn(page, 'admin')

  await page.goto(`${baseUrl}/projects/new`)
  await page.waitForLoadState('networkidle')
  await page.fill('[data-testid="new-project-code"]', CODE)
  await page.fill('[data-testid="new-project-name"]', NAME)
  await page.selectOption('[data-testid="new-project-type"]', 'billable')
  await page.selectOption('[data-testid="new-project-cou"]', { label: COU_LABEL })
  await page.fill('[data-testid="new-project-budget"]', '1000.00')
  await page.fill('[data-testid="new-project-from"]', from)
  await page.fill('[data-testid="new-project-to"]', to)
  await page.click('[data-testid="new-project-submit"]')

  await page.waitForURL(/\/allocations\/[0-9a-f-]{36}$/)

  for (const email of [LEAD, MEMBER_2, MEMBER_3]) {
    await page.fill('[data-testid="dev-add-search"]', email)
    const addBtn = page.locator(`[data-testid="dev-add-${ids[email]}"]`).first()
    await addBtn.waitFor({ state: 'visible' })
    await addBtn.click()
    await page.locator(`[data-testid="remove-${ids[email]}"]`).waitFor({ state: 'visible' })
    await page.fill('[data-testid="dev-add-search"]', '')
  }

  await page.click('[data-testid="mode-per-dev-fixed"]')
  await page.locator(`[data-testid="cap-${ids[LEAD]}"]`).waitFor({ state: 'visible' })
  await page.click('[data-testid="split-evenly"]')
  await page.fill(`[data-testid="cap-${ids[LEAD]}"]`, '600.00')
  await page.fill(`[data-testid="cap-${ids[MEMBER_2]}"]`, '200.00')
  await page.fill(`[data-testid="cap-${ids[MEMBER_3]}"]`, '200.00')
  await page.click('[data-testid="save-split"]')
  await expect(page.locator('[data-testid="split-saved"]')).toBeVisible()

  const emit = await emitSessionForAssignment({ teammateEmail: LEAD, projectCode: CODE })
  expect(emit.attributionRowsWritten).toBeGreaterThan(0)

  await devSignIn(page, 'developer')
  await page.goto(`${baseUrl}/`)
  await page.waitForLoadState('networkidle')
  const bucket = page.locator(`[data-testid="usage-bucket-${CODE}"]`)
  await expect(bucket).toBeVisible()
  await expect(bucket).toContainText('600.00')
  await expect(bucket).toContainText('42.00')

  await devSignIn(page, 'manager')
  await page.goto(`${baseUrl}/rollups`)
  await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: /By project/ }).click()
  const projectTable = page.locator('[data-testid="project-table"]')
  await expect(projectTable).toBeVisible()
  await expect(projectTable).toContainText(NAME)

  await devSignIn(page, 'finance')
  await page.goto(`${baseUrl}/finance`)
  await page.waitForLoadState('networkidle')
  const couTable = page.locator('[data-testid="cou-table"]')
  await expect(couTable).toContainText(COU_LABEL)
  await page.click('[data-testid="expand-echo"]')
  const breakdown = page.locator('[data-testid="breakdown-echo"]')
  await expect(breakdown).toBeVisible()
  await expect(breakdown).toContainText(NAME)
})
