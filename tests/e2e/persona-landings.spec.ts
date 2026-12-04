import { test, expect } from '@playwright/test'
import { baseUrl, signInAs } from './helpers'

test.beforeEach(() => {
  test.skip(true, 'reporting cutover — rewrite this spec against /reporting (see cutover PR)')
})

test.describe('Persona landings', () => {
  test('developer (priya) lands with seeded buckets + 2 inbox items + two-lane hero', async ({ page }) => {
    await signInAs(page, 'developer')
    await expect(page.locator('h1')).toContainText('Hello Priya.')

    const hero = page.locator('[data-testid="hero-summary"]')
    await expect(hero).toBeVisible()
    await expect(hero).toContainText('Budgeted ·')
    await expect(hero).toContainText('Unallocated · base allowance')
    await expect(page.locator('[data-testid="hero-status"]')).toBeVisible()

    await expect(page.locator('[data-testid="usage-bucket-CSL-DRP"]')).toBeVisible()
    await expect(page.locator('[data-testid="usage-bucket-CSL-AII"]')).toBeVisible()
    await expect(page.locator('[data-testid="usage-bucket-INT-PLT"]')).toBeVisible()

    await expect(page.locator('main')).not.toContainText('vs last month')

    const unread = (await (
      await page.request.get(`${baseUrl}/api/v1/me/inbox?ack_state=unread&limit=1`)
    ).json()) as { total: number }
    expect(unread.total).toBeGreaterThan(0)
    await expect(
      page.locator('[data-testid="inbox-bell"] span.bg-brand-hunger'),
    ).toHaveText(String(unread.total))
  })

  test('manager (anil) lands on /rollups WITHOUT a 500', async ({ page }) => {
    await signInAs(page, 'manager')
    expect(page.url()).toContain('/rollups')
    await expect(page.locator('h1')).toContainText('Practice Delta rollup')
    await expect(page.locator('main')).toBeVisible()
  })

  test("manager's homepage (when visited directly) shows CSL-AII Contributed", async ({ page }) => {
    await signInAs(page, 'manager')
    await page.goto(`${baseUrl}/`)
    await expect(page.locator('h1')).toContainText('Hello Anil.')
    await expect(page.locator('[data-testid="project-bucket-list"] li')).toHaveCount(3)
    const aflRow = page.locator('[data-testid="project-bucket-list"] li').filter({ hasText: 'CSL-AII' })
    await expect(aflRow.locator('[data-testid="contributed-badge"]')).toBeVisible()
  })

  test('admin (lena) lands on the Overview launcher', async ({ page }) => {
    await signInAs(page, 'admin')
    expect(page.url()).toContain('/admin')
    await expect(page.locator('h1')).toContainText('Overview')
    await expect(page.locator('[data-testid="admin-overview-stats"]')).toBeVisible()
    await expect(page.locator('[data-testid="admin-needs"]')).toBeVisible()
    await expect(page.locator('[data-testid="admin-nav-teammates"]')).toBeVisible()
    await expect(page.locator('[data-testid="admin-nav-providers"]')).toBeVisible()
  })

  test('finance (mara) lands on /finance with Practice Delta as top CoU', async ({ page }) => {
    await signInAs(page, 'finance')
    expect(page.url()).toContain('/finance')
    await expect(page.locator('h1')).toContainText('Month-end cross-charge')
    await expect(page.locator('table tbody tr').first()).toContainText('Practice Delta')
    await expect(page.locator('table tbody tr').first()).toContainText(/\$12,\d{3}/)
  })

  test('the seeded sync-conflict is a count on Admin, Reconciliation, not an inbox item (issue 693)', async ({ page }) => {
    await signInAs(page, 'finance')
    await page.goto(`${baseUrl}/inbox`)
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid^="inbox-row-"]', { hasText: 'conflict' })).toHaveCount(0)
    await expect(page.locator('[data-testid="nav-count-/admin"]')).toBeVisible()
    await page.goto(`${baseUrl}/admin/reconciliation`)
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid="alert-list-admin-reconciliation"] [data-testid="alert-line-sync-conflict"]').first()).toContainText('Northwind')
  })

})
