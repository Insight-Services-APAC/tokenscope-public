import { test, expect } from '@playwright/test'
import { baseUrl, signInAs } from './helpers'

test.describe('Admin audit log: who did what (#840)', () => {
  test('opens on People\'s actions, reads as sentences and does not scroll sideways at 1440 px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await signInAs(page, 'admin')
    await page.goto(`${baseUrl}/admin/audit`)
    await page.waitForLoadState('networkidle')

    await expect(page.locator('[data-testid="admin-audit-mode-people"]')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByText('Append-only mutation trail')).toHaveCount(0)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)

    await page.click('[data-testid="admin-audit-mode-automatic"]')
    await expect(page.locator('[data-testid="admin-audit-mode-automatic"]')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('[data-testid="admin-audit-actor-filter"]')).toHaveCount(0)
  })
})
