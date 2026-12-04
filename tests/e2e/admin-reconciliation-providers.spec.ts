import { test, expect } from '@playwright/test'
import { baseUrl, signInAs } from './helpers'

test.describe('Admin reconciliation — providers onboarding (region admin)', () => {
  test('Providers tab: the region-clamped Orgs table and Add org, no estate-wide config', async ({ page }) => {
    await signInAs(page, 'admin')
    await page.goto(`${baseUrl}/admin/reconciliation`)
    await page.waitForLoadState('networkidle')

    await page.click('[data-testid="admin-recon-tab-providers"]')
    await expect(page.locator('[data-testid="admin-recon-providers"]')).toBeVisible()

    const orgs = page.locator('[data-testid="admin-recon-org-empty"], [data-testid^="admin-recon-org-"]').first()
    await expect(orgs).toBeVisible()
    await expect(page.locator('[data-testid="admin-recon-add-org"]')).toBeVisible()

    await expect(page.locator('[data-testid="admin-recon-add-enterprise"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="admin-recon-ent-empty"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="admin-recon-coverage-banner"]')).toHaveCount(0)
    await expect(page.getByText('coverage unknown')).toHaveCount(0)
  })

  test('Add Org dialog: GitHub only for a region admin, with a working enterprise picker', async ({ page }) => {
    await signInAs(page, 'admin')
    await page.goto(`${baseUrl}/admin/reconciliation`)
    await page.waitForLoadState('networkidle')
    await page.click('[data-testid="admin-recon-tab-providers"]')

    await page.click('[data-testid="admin-recon-add-org"]')
    await expect(page.locator('[data-testid="provider-org-dialog"]')).toBeVisible()

    await expect(page.locator('[data-testid="po-provider"]')).toHaveValue('github')
    await expect(page.locator('[data-testid="po-provider"] option[value="anthropic"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="po-anthropic-platform-only"]')).toBeVisible()
    await expect(page.locator('[data-testid="po-cred"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="po-discover"]')).toHaveCount(0)

    await expect(page.locator('[data-testid="po-enterprise"]')).toBeVisible()
    await expect(page.locator('[data-testid="po-org-id-gh"]')).toBeVisible()

    await page.click('[data-testid="provider-org-cancel"]')
    await expect(page.locator('[data-testid="provider-org-dialog"]')).toHaveCount(0)
  })
})
