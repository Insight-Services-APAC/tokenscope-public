import { test, expect } from '@playwright/test'
import { baseUrl, signInAs } from './helpers'

test.describe('Convergence — data parity across surfaces', () => {
  test('manager sees CSL-AII with Contributed chip + Over status + matching dollars', async ({
    page,
  }) => {
    await signInAs(page, 'manager')
    await page.goto(`${baseUrl}/`)
    await page.waitForLoadState('networkidle')

    const hero = page.locator('[data-testid="hero-summary"]')
    await expect(hero).toContainText('$12,710.00')
    await expect(hero).toContainText('$12,500.00')
    await expect(hero).toContainText('102% of allocated')
    await expect(page.locator('[data-testid="hero-status"]')).toHaveText('Over')

    await expect(page.locator('main')).not.toContainText('vs last month')

    const aflRow = page.locator('[data-testid="project-bucket-list"] li').filter({ hasText: 'CSL-AII' })
    await expect(aflRow.locator('[data-testid="contributed-badge"]')).toBeVisible()
    await expect(aflRow).toContainText('$12,710.00')
    await expect(aflRow).toContainText('$12,500.00')
    await expect(aflRow).toContainText('Over')

    const nabRow = page.locator('[data-testid="project-bucket-list"] li').filter({ hasText: 'NWB-CIB' })
    await expect(nabRow.locator('[data-testid="contributed-badge"]')).toHaveCount(0)
  })

  test("developer's bucket card does NOT include CSL-AII as over-budget", async ({ page }) => {
    await signInAs(page, 'developer')
    const aflRow = page.locator('[data-testid="project-bucket-list"] li').filter({ hasText: 'CSL-AII' })
    await expect(aflRow).toContainText('$0.00')
    await expect(aflRow).toContainText('Healthy')
    await expect(aflRow.locator('[data-testid="contributed-badge"]')).toHaveCount(0)
  })

  test('over-budget drawer body numbers match the bucket card numbers exactly', async ({
    page,
  }) => {
    await signInAs(page, 'manager')
    await page.goto(`${baseUrl}/inbox`)
    await page.waitForLoadState('networkidle')

    await page.click('[data-testid^="inbox-row-"] button')
    await expect(page.locator('[data-testid="inbox-drawer"]')).toBeVisible()
    await expect(page.locator('[data-testid="inbox-drawer"]')).toHaveAttribute(
      'data-variant',
      'over-budget',
    )

    const drawerBody = page.locator('[data-testid="inbox-drawer"]')
    await expect(drawerBody).toContainText('$12,710.00')
    await expect(drawerBody).toContainText('$12,500.00')
    await expect(drawerBody).toContainText('102% used')
  })

  test('"Open project" → /projects/{code}, the project page, not the budget editor (PM recipient)', async ({
    page,
  }) => {
    await signInAs(page, 'developer')
    await page.goto(`${baseUrl}/inbox`)
    await page.waitForLoadState('networkidle')
    await page
      .locator('[data-testid^="inbox-row-"]', { hasText: /over its \w+ budget/ })
      .locator('button')
      .first()
      .click()

    const openLink = page.locator('[data-testid="drawer-open-project"]')
    await expect(openLink).toBeVisible()
    const href = await openLink.getAttribute('href')
    expect(href).toBe('/projects/CSL-AII')

    await openLink.click()
    await page.waitForURL(/\/projects\/CSL-AII$/)
  })

  test('"Add top-up" → /allocations/{id}?focus=topup + form expanded + amount focused + item NOT auto-resolved (PM recipient)', async ({
    page,
  }) => {
    await signInAs(page, 'developer')
    await page.goto(`${baseUrl}/inbox`)
    await page.waitForLoadState('networkidle')
    await page
      .locator('[data-testid^="inbox-row-"]', { hasText: /over its \w+ budget/ })
      .locator('button')
      .first()
      .click()

    const topupBtn = page.locator('[data-testid="drawer-action-add-topup"]')
    await expect(topupBtn).toBeVisible()
    const href = await topupBtn.getAttribute('href')
    expect(href).toMatch(/^\/allocations\/[0-9a-f-]+\?focus=topup$/)

    await topupBtn.click()
    await page.waitForURL(/\/allocations\/[0-9a-f-]+\?focus=topup$/)
    await expect(page.locator('[data-testid="topup-form"]')).toBeVisible()
    await expect(page.locator('[data-testid="topup-amount"]')).toBeFocused()

    const inboxResp = await page.request.get(`${baseUrl}/api/v1/me/inbox`)
    const inboxBody = (await inboxResp.json()) as {
      items: Array<{ category: string; ack_state: string }>
    }
    const overBudget = inboxBody.items.find((i) => i.category === 'over-budget')
    expect(overBudget?.ack_state).toBe('read')
  })

  test('contributor without editor authority gets the alert with links WITHHELD', async ({
    page,
  }) => {
    await signInAs(page, 'manager')
    await page.goto(`${baseUrl}/inbox`)
    await page.waitForLoadState('networkidle')
    const row = page.locator('[data-testid^="inbox-row-"]', { hasText: /over its \w+ budget/ })
    await expect(row).toBeVisible()
    await row.locator('button').first().click()

    await expect(page.locator('[data-testid="inbox-drawer"]')).toBeVisible()
    await expect(page.locator('[data-testid="drawer-open-project"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="drawer-action-add-topup"]')).toHaveCount(0)
  })

  test('inbox bell badge reflects the full unread count, not the limit-bounded total', async ({
    page,
  }) => {
    await signInAs(page, 'developer')
    const inboxResp = await page.request.get(
      `${baseUrl}/api/v1/me/inbox?ack_state=unread&limit=1`,
    )
    const inboxBody = (await inboxResp.json()) as { items: unknown[]; total: number }
    expect(inboxBody.items.length).toBe(1)
    expect(inboxBody.total).toBeGreaterThan(1)

    const bellBadge = page.locator(
      '[data-testid="inbox-bell"] span.bg-brand-hunger',
    )
    await expect(bellBadge).toBeVisible()
    await expect(bellBadge).toHaveText(String(inboxBody.total))
    await expect(page.locator('[data-testid="inbox-bell"]')).toHaveAttribute(
      'aria-label',
      `Inbox, ${inboxBody.total} unread`,
    )
  })
})
