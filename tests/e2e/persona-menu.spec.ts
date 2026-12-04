import { test, expect } from '@playwright/test'
import { baseUrl, signInAs, switchPersonaViaMenu } from './helpers'

test.describe('Persona menu', () => {
  test('menu opens, lists the 4 header personas + account + sign out', async ({ page }) => {
    await signInAs(page, 'manager')
    await page.click('[data-testid="role-badge"]')
    const menu = page.locator('[data-testid="user-menu"]')
    await expect(menu).toBeVisible()
    await expect(menu.locator('[data-testid="menu-switch-developer"]')).toBeVisible()
    await expect(menu.locator('[data-testid="menu-switch-manager"]')).toBeVisible()
    await expect(menu.locator('[data-testid="menu-switch-admin"]')).toBeVisible()
    await expect(menu.locator('[data-testid="menu-switch-finance"]')).toBeVisible()
    await expect(menu.locator('[data-testid="menu-account"]')).toBeVisible()
    await expect(menu.locator('[data-testid="menu-sign-out"]')).toBeVisible()
    await expect(menu.locator('[data-testid="menu-switch-manager"]')).not.toContainText('Current')
  })

  test('switching persona via the menu navigates to that persona landing', async ({ page }) => {
    await signInAs(page, 'developer')
    await switchPersonaViaMenu(page, 'admin')
    await expect(page.locator('h1')).toContainText('Overview')
    await switchPersonaViaMenu(page, 'finance')
    await expect(page.locator('h1')).toContainText('Reporting')
  })

  test('sign out clears the session and redirects to /login', async ({ page }) => {
    await signInAs(page, 'developer')
    await page.click('[data-testid="role-badge"]')
    await page.click('[data-testid="menu-sign-out"]')
    await page.waitForURL(/\/login(\?|$)/)
    const me = await page.request.get(`${baseUrl}/api/v1/auth/me`)
    const body = (await me.json()) as { authenticated: boolean }
    expect(body.authenticated).toBe(false)
  })

  test('visiting a protected route after sign-out redirects to /login?next=…', async ({ page }) => {
    await signInAs(page, 'developer')
    await page.click('[data-testid="role-badge"]')
    await page.click('[data-testid="menu-sign-out"]')
    await page.waitForURL(/\/login(\?|$)/)
    await page.goto(`${baseUrl}/inbox`)
    await page.waitForURL(/\/login\?next=/)
    expect(page.url()).toContain('next=')
  })

  test('Escape closes the menu', async ({ page }) => {
    await signInAs(page, 'manager')
    await page.click('[data-testid="role-badge"]')
    await expect(page.locator('[data-testid="user-menu"]')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-testid="user-menu"]')).toHaveCount(0)
  })
})
