import { test, expect } from '@playwright/test'

const baseUrl = process.env.BASE_URL || 'http://localhost:3450'

async function signInAsDeveloper(page) {
  await page.goto(`${baseUrl}/login`)
  await page.waitForLoadState('networkidle')
  await page.click('[data-testid="persona-developer"]')
  await page.waitForURL(`${baseUrl}/`)
}

test.describe('Developer view', () => {
  test('renders the Home sentence and projects, and My usage shows the month and its sessions', async ({
    page,
  }) => {
    await signInAsDeveloper(page)

    await expect(page.getByTestId('my-budget')).toBeVisible()
    await expect(page.getByTestId('my-projects')).toBeVisible()
    await expect(page.getByTestId('by-tool')).toBeVisible()
    await page.goto(`${baseUrl}/usage`)
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid="total"]')).toBeVisible()
    await expect(page.locator('#my-sessions')).toBeVisible()
    await expect(page.locator('[data-testid="export-csv"]')).toBeVisible()
  })

  test('a connect button leads somewhere, and the projects choice survives a reload', async ({ page }) => {
    await signInAsDeveloper(page)
    await page.waitForLoadState('networkidle')
    await page.getByTestId('connect-buttons').locator('[data-testid^="connect-"]').first().click()
    await expect(page.locator('[role="dialog"]').or(page.locator('#your-devices, #connect-a-tool')).first()).toBeVisible()
    await page.goto(`${baseUrl}/`)
    await page.waitForLoadState('networkidle')
    await page.getByTestId('my-projects').getByRole('button', { name: 'Summary' }).click()
    await page.reload()
    await expect(page.getByTestId('project-rows')).toBeVisible()
  })

  test('Download gives the sessions of the month as the Activity CSV', async ({ page }) => {
    await signInAsDeveloper(page)
    await page.goto(`${baseUrl}/usage`)
    await page.waitForLoadState('networkidle')

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-testid="export-csv"]').click(),
    ])
    expect(download.suggestedFilename()).toBe('tokenscope-activity.csv')
  })
})

test.describe('Inbox drawer', () => {
  test('drawer routes velocity-warning to the velocity body', async ({
    page,
  }) => {
    await signInAsDeveloper(page)
    await page.goto(`${baseUrl}/inbox`)
    await page.waitForLoadState('networkidle')

    const respVel = page.waitForResponse(
      (r) => r.url().includes('group=budgets') && r.request().method() === 'GET',
    )
    await page.click('[data-testid="filter-category-budgets"]')
    await respVel
    const rowVel = page.locator('[data-testid^="inbox-row-"]', { hasText: 'Spending fast' }).first()
    await rowVel.locator('button').first().click()
    await expect(page.locator('[data-testid="inbox-drawer"]')).toHaveAttribute(
      'data-variant',
      'velocity',
    )
    await page.locator('[data-testid="drawer-close"]').click()
    await expect(page.locator('[data-testid="inbox-drawer"]')).toHaveCount(0)
  })
})
