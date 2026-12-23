import { test, expect } from '@playwright/test'

const baseUrl = process.env.BASE_URL || 'http://localhost:3450'

async function signInAsDeveloper(page) {
  await page.goto(`${baseUrl}/login`)
  await page.waitForLoadState('networkidle')
  await page.click('[data-testid="persona-developer"]')
  await page.waitForURL(`${baseUrl}/`)
}

test.describe('Developer view', () => {
  test('renders the Home sentence and projects, and My usage opens the Activity table on request', async ({
    page,
  }) => {
    await signInAsDeveloper(page)

    await expect(page.locator('[data-testid="hero-summary"]')).toBeVisible()
    await expect(page.locator('[data-testid="project-bucket-list"]')).toBeVisible()
    await expect(page.locator('[data-testid="recent-spend"]')).toBeVisible()
    await page.goto(`${baseUrl}/usage`)
    await page.waitForLoadState('networkidle')
    await page.click('[data-testid="activity-open"]')
    await expect(page.locator('[data-testid="activity-card"]')).toBeVisible()
    await expect(page.locator('[data-testid="export-csv"]')).toBeVisible()
  })

  test('recent-spend switcher renders rolling 7/30/90-day windows', async ({ page }) => {
    await signInAsDeveloper(page)
    const recent = page.getByTestId('recent-spend')
    const seven = recent.getByTestId('window-7')
    const thirty = recent.getByTestId('window-30')
    const ninety = recent.getByTestId('window-90')
    await expect(seven).toBeVisible()
    await expect(thirty).toHaveAttribute('aria-pressed', 'true')
    await expect(ninety).toBeVisible()
    await seven.click()
    await expect(seven).toHaveAttribute('aria-pressed', 'true')
  })

  test('Export CSV button triggers a download of the Activity CSV', async ({ page }) => {
    await signInAsDeveloper(page)
    await page.goto(`${baseUrl}/usage`)
    await page.waitForLoadState('networkidle')
    await page.click('[data-testid="activity-open"]')

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-testid="export-csv"]').click(),
    ])
    expect(download.suggestedFilename()).toBe('tokenscope-activity.csv')
  })
})

test.describe('Inbox drawer', () => {

  test('drawer routes velocity-warning to the velocity body and untagged-backlog to the untagged body', async ({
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

    const respUnt = page.waitForResponse(
      (r) => r.url().includes('group=data-health') && r.request().method() === 'GET',
    )
    await page.click('[data-testid="filter-category-data-health"]')
    await respUnt
    const rowUnt = page.locator('[data-testid^="inbox-row-"]', { hasText: 'Usage not recorded' }).first()
    await rowUnt.locator('button').first().click()
    await expect(page.locator('[data-testid="inbox-drawer"]')).toHaveAttribute(
      'data-variant',
      'sections',
    )
    await expect(page.locator('[data-testid="drawer-action-primary"]')).toContainText('Open my devices')
  })
})
