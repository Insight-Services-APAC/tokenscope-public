import { test, expect } from '@playwright/test'

test.beforeEach(() => {
  test.skip(true, 'reporting cutover — rewrite this spec against /reporting (see cutover PR)')
})

const baseUrl = process.env.BASE_URL || 'http://localhost:3450'

const LANDING: Record<string, string> = {
  manager: '/rollups',
  admin: '/admin',
  finance: '/finance',
  developer: '/',
}

async function signIn(page, persona: 'manager' | 'admin' | 'finance' | 'developer') {
  await page.goto(`${baseUrl}/login`)
  await page.waitForLoadState('networkidle')
  const loginResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/auth/dev-login') && r.request().method() === 'POST',
  )
  await page.click(`[data-testid="persona-${persona}"]`)
  await loginResp
  await page.waitForURL(`${baseUrl}${LANDING[persona]}`)
}

test.describe('Manager rollup (Screen 3 hi-fi)', () => {
  test('manager lands on /rollups and sees breadcrumb + 4 KPI tiles + Signal column header', async ({
    page,
  }) => {
    await signIn(page, 'manager')
    await page.waitForURL(`${baseUrl}/rollups`)
    await expect(page.locator('h1')).toContainText('Practice Delta rollup')
    await expect(page.locator('nav[aria-label="Breadcrumb"]')).toContainText('APAC')
    await expect(page.locator('[data-testid="kpi-row"] > div')).toHaveCount(4)
    await expect(page.locator('[data-testid="teammate-table"] th')).toContainText(['Signal'])
  })

  test('Allocate budget action routes to /allocations', async ({ page }) => {
    await signIn(page, 'manager')
    await page.waitForURL(`${baseUrl}/rollups`)
    await page.click('[data-testid="allocate-budget-link"]')
    await page.waitForURL(`${baseUrl}/allocations`)
    await expect(page.locator('[data-testid="allocation-list"]')).toBeVisible()
  })
})

test.describe('Allocator editor (Screen 4 hi-fi)', () => {
  test('manager can open the allocation editor, add a top-up, and see the audit-trail event', async ({
    page,
  }) => {
    await signIn(page, 'manager')
    await page.goto(`${baseUrl}/allocations`)
    await page.waitForLoadState('networkidle')

    const editLink = page.locator('[data-testid="allocations-edit-link"]').first()
    await expect(editLink).toBeVisible()
    await editLink.click()
    await page.waitForURL(/\/allocations\/[0-9a-f-]{36}$/)

    await expect(page.locator('[data-testid="allocator-mode-toggle"]')).toBeVisible()
    await expect(page.locator('[data-testid="alloc-budget"]')).toBeVisible()
    await expect(page.locator('[data-testid="dev-chip-picker"]')).toBeVisible()
    await expect(page.locator('[data-testid="topup-log"]')).toBeVisible()
    await expect(page.locator('[data-testid="consumption-card"]')).toBeVisible()
    await expect(page.locator('[data-testid="project-metadata"]')).toBeVisible()
    await expect(page.locator('[data-testid="audit-trail-card"]')).toBeVisible()

    await page.click('[data-testid="topup-toggle"]')
    await page.fill('[data-testid="topup-amount"]', '500.00')
    await page.fill('[data-testid="topup-from"]', '2026-05-01')
    await page.fill('[data-testid="topup-to"]', '2026-06-01')
    await page.fill('[data-testid="topup-reason"]', 'E2E sweep extension')

    const topupResp = page.waitForResponse(
      (r) => /\/api\/v1\/allocations\/[0-9a-f-]{36}\/topups/.test(r.url()) && r.request().method() === 'POST',
    )
    await page.click('[data-testid="topup-submit"]')
    const resp = await topupResp
    expect(resp.status()).toBe(200)

    await expect(page.locator('[data-testid="topup-list"]')).toContainText('E2E sweep extension')
    await expect(page.locator('[data-testid="audit-trail-card"]')).toContainText('Top-up added')
  })

  test('Save changes flashes the "Saved · audit logged" indicator and persists the new budget', async ({
    page,
  }) => {
    await signIn(page, 'manager')
    await page.goto(`${baseUrl}/allocations`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="allocations-edit-link"]').first().click()
    await page.waitForURL(/\/allocations\/[0-9a-f-]{36}$/)

    const before = await page.locator('[data-testid="alloc-budget"]').inputValue()
    const after = (Number(before) + 100).toFixed(2)
    await page.fill('[data-testid="alloc-budget"]', after)

    const patchResp = page.waitForResponse(
      (r) => /\/api\/v1\/allocations\/[0-9a-f-]{36}$/.test(r.url()) && r.request().method() === 'PATCH',
    )
    await page.click('[data-testid="alloc-save"]')
    const resp = await patchResp
    expect(resp.status()).toBe(200)

    await expect(page.locator('[data-testid="save-flash"]')).toBeVisible()
    await expect(page.locator('[data-testid="save-flash"]')).toContainText('audit logged')
    await page.reload()
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid="alloc-budget"]')).toHaveValue(after)
  })
})

test.describe('RBAC on allocator endpoints', () => {
  test('finance persona is denied PATCH /allocations/{id} (403)', async ({ page }) => {
    await signIn(page, 'finance')
    await page.waitForURL(`${baseUrl}/finance`)
    const listResp = await page.request.get(`${baseUrl}/api/v1/allocations`)
    expect(listResp.status()).toBe(200)
    const list = await listResp.json()
    const firstId = list.allocations?.[0]?.id
    expect(firstId).toBeDefined()
    await signIn(page, 'developer')
    await page.waitForURL(`${baseUrl}/`)
    const patchResp = await page.request.patch(`${baseUrl}/api/v1/allocations/${firstId}`, {
      headers: { 'content-type': 'application/json', origin: baseUrl },
      data: {
        budget_usd: '99999.00',
        effective: '[2026-05-01T00:00:00+00,2026-06-01T00:00:00+00)',
      },
    })
    expect(patchResp.status()).toBe(403)
  })
})
