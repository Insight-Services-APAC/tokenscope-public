import { test, expect } from '@playwright/test'
import { baseUrl, signInAs } from './helpers'

test.describe('Convergence — data parity across surfaces', () => {
  test("developer's card for CSL-AII is not marked over", async ({ page }) => {
    await signInAs(page, 'developer')
    const card = page.getByTestId('project-CSL-AII')
    await expect(card).toContainText('$0')
    await expect(card).not.toContainText('Over my part')
  })

  test('the over-budget line on Projects says what the alert says, and leads to the project', async ({ page }) => {
    await signInAs(page, 'developer')
    const res = await page.request.get(`${baseUrl}/api/v1/me/alerts?menu=my-projects`)
    const { lines } = (await res.json()) as { lines: Array<{ kind: string; line: string; href: string | null }> }
    const over = lines.find((l) => l.kind === 'over-budget')
    expect(over, 'the seed holds CSL-AII over its budget').toBeTruthy()

    await page.goto(`${baseUrl}/projects`)
    const row = page.getByTestId('waiting-over-budget')
    await expect(row).toContainText(over!.line)
    await row.getByRole('link').click()
    await page.waitForURL(`${baseUrl}${over!.href}`)
  })

  test('the inbox bell shows the unread count the server reports', async ({ page }) => {
    await signInAs(page, 'developer')
    const res = await page.request.get(`${baseUrl}/api/v1/me/inbox?ack_state=unread&limit=1`)
    const { total } = (await res.json()) as { total: number }
    expect(total).toBeGreaterThan(0)

    await expect(page.locator('[data-testid="inbox-bell"]')).toHaveAttribute('aria-label', `Inbox, ${total} unread`)
  })
})
