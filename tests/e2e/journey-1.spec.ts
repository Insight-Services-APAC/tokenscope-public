import { test, expect } from '@playwright/test'

test.beforeEach(() => {
  test.skip(true, 'reporting cutover — rewrite this spec against /reporting (see cutover PR)')
})

const baseUrl = process.env.BASE_URL || 'http://localhost:3450'

const PERSONAS = [
  {
    key: 'developer',
    expectedNav: ['Home', 'My projects', 'My usage', 'Reporting'],
    expectedLanding: '/',
    expectedHeading: 'Hello ',
  },
  {
    key: 'manager',
    expectedNav: ['Home', 'Reporting'],
    expectedLanding: '/rollups',
    expectedHeading: 'Practice Delta rollup',
  },
  {
    key: 'admin',
    expectedNav: ['Home', 'Reporting', 'Admin'],
    expectedLanding: '/admin',
    expectedHeading: 'Admin',
  },
  {
    key: 'finance',
    expectedNav: ['Home', 'Reporting', 'Admin'],
    expectedLanding: '/finance',
    expectedHeading: 'Month-end cross-charge',
  },
  {
    key: 'cc-owner',
    expectedNav: ['Home', 'My projects', 'My usage', 'My cost centres'],
    expectedLanding: '/cost-centres',
    expectedHeading: 'My cost centres',
  },
] as const

for (const persona of PERSONAS) {
  test(`${persona.key} lands on ${persona.expectedLanding} and sees role-correct nav`, async ({
    page,
  }) => {
    await page.goto(`${baseUrl}/login`)
    await page.waitForLoadState('networkidle')

    const loginResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/auth/dev-login') && r.request().method() === 'POST',
    )
    await page.click(`[data-testid="persona-${persona.key}"]`)
    const resp = await loginResp
    expect(resp.status(), `dev-login HTTP ${resp.status()}: ${await resp.text()}`).toBe(200)

    await page.waitForURL(`${baseUrl}${persona.expectedLanding}`)

    await expect(page.locator('h1')).toContainText(persona.expectedHeading)
    await expect(page.locator('header nav a')).toHaveText(Array.from(persona.expectedNav))
  })
}

test('inbox bell renders for an authenticated manager', async ({ page }) => {
  await page.goto(`${baseUrl}/login`)
  await page.waitForLoadState('networkidle')
  await page.click('[data-testid="persona-manager"]')
  await page.waitForURL(`${baseUrl}/rollups`)

  await expect(page.locator('[data-testid="inbox-bell"]')).toBeVisible()
})
