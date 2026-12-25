import { test, expect } from '@playwright/test'
import { baseUrl, signInAs } from './helpers'

test.describe('Sort my work', () => {
  test('opens from the header on any page and gives focus back when closed', async ({ page }) => {
    await signInAs(page, 'developer')
    await page.goto(`${baseUrl}/projects`)
    await page.waitForLoadState('networkidle')
    const button = page.locator('[data-testid="header-sort-my-work"]')
    await button.click()
    const dialog = page.getByRole('dialog', { name: 'Sort my work' })
    await expect(dialog.getByRole('tab')).toHaveCount(4)
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(button).toBeFocused()
  })

  test('opens from ?sort= and leaves the address when closed', async ({ page }) => {
    await signInAs(page, 'developer')
    await page.goto(`${baseUrl}/usage?sort=check`)
    const dialog = page.getByRole('dialog', { name: 'Sort my work' })
    await expect(dialog.getByRole('tab', { selected: true })).toContainText('Check the labels')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page).toHaveURL(`${baseUrl}/usage`)
  })

  test('is in the menu on a phone, full screen, without sliding sideways', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 })
    await signInAs(page, 'developer')
    await page.locator('[data-testid="app-nav-toggle"]').click()
    await page.locator('[data-testid="menu-sort-my-work"]').click()
    const dialog = page.getByRole('dialog', { name: 'Sort my work' })
    for (const tab of ['No project', 'No kind of work', 'Check the labels', 'Already sorted']) {
      await dialog.getByRole('tab', { name: new RegExp(tab) }).click()
      expect(await dialog.evaluate((el) => [el.clientWidth, el.scrollWidth - el.clientWidth])).toEqual([360, 0])
    }
  })
})
