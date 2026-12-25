import { test, expect } from '@playwright/test'
import postgres from 'postgres'

const baseUrl = process.env.BASE_URL || 'http://localhost:3450'

const LANDING: Record<string, string> = {
  'cc-owner': '/cost-centres',
  developer: '/',
  manager: '/reporting?scope=region',
  admin: '/admin',
}

// why(security): a region admin can only make an existing teammate an owner, and nobody in the dev directory is one in the seed.
async function makeDirectoryPersonATeammate(oid: string, email: string, name: string) {
  const client = postgres(process.env.DATABASE_URL!, { max: 1, idle_timeout: 5 })
  try {
    await client`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      SELECT ${oid}, ${email}, ${name}, u.region_id, u.id FROM org_unit u WHERE u.code = 'foxtrot'
      ON CONFLICT DO NOTHING`
  } finally {
    await client.end({ timeout: 5 })
  }
}

async function signIn(page, persona: keyof typeof LANDING) {
  await page.goto(`${baseUrl}/login`)
  await page.waitForLoadState('networkidle')
  const loginResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/auth/dev-login') && r.request().method() === 'POST',
  )
  await page.click(`[data-testid="persona-${persona}"]`)
  await loginResp
  await page.waitForURL(`${baseUrl}${LANDING[persona]}`)
}

test.describe.skip('CC owner — the P&L view (J3)', () => {
  test('cc-owner persona lands on /cost-centres with both owned centres', async ({ page }) => {
    await signIn(page, 'cc-owner')
    await expect(page.locator('[data-testid="my-cost-centres"]')).toBeVisible()
    await expect(page.locator('[data-testid="cost-centre-delta"]')).toBeVisible()
    await expect(page.locator('[data-testid="cost-centre-echo"]')).toBeVisible()
    await expect(page.locator('[data-testid="cc-project-CSL-AII"]')).toContainText('PM: Priya Iyer')
  })

  test('nav shows My cost centres for the owner; drill-through reaches project detail', async ({ page }) => {
    await signIn(page, 'cc-owner')
    await expect(page.locator('nav a[href="/cost-centres"]')).toBeVisible()
    await page.click('[data-testid="cc-project-CSL-AII"]')
    await page.waitForURL(`${baseUrl}/projects/CSL-AII`)
    await expect(page.locator('[data-testid="project-dashboard"]')).toBeVisible()
    await expect(page.locator('[data-testid="team-card"]')).toBeVisible()
    await expect(page.locator('[data-testid^="member-"]')).toHaveCount(0)
  })

  test('a manager who owns nothing gets the empty state and no nav entry', async ({ page }) => {
    await signIn(page, 'manager')
    await expect(page.locator('nav a[href="/cost-centres"]')).toHaveCount(0)
    await page.goto(`${baseUrl}/cost-centres`)
    await expect(page.locator('[data-testid="my-cost-centres-empty"]')).toBeVisible()
  })
})

test.describe('Region admin — owner assignment (J4)', () => {
  test('cost-centres tab shows owner chips and the checklist tracks the relationship steps', async ({ page }) => {
    await signIn(page, 'admin')
    await page.goto(`${baseUrl}/admin/regions`)
    await page.click('[data-testid="region-manage-demo"]')
    await page.waitForURL(/\/admin\/regions\/.+/)
    await page.waitForLoadState('networkidle')

    await expect(page.locator('[data-testid="cc-owners-delta"]')).toContainText('Owen Cole')
    await expect(page.locator('[data-testid="cc-owners-foxtrot"]')).toContainText('No owner')

    await page.click('[data-testid="admin-tab-checklist"]')
    await expect(page.locator('[data-testid="panel-checklist"]')).toContainText('Assign Business Unit owners')
    await expect(page.locator('[data-testid="panel-checklist"]')).toContainText('Designate project managers')
  })

  test('assign + revoke an owner on Foxtrot via the modal', async ({ page }) => {
    await makeDirectoryPersonATeammate('dir-oid-0001', 'sasha.kumar@example.com', 'Sasha Kumar')
    await signIn(page, 'admin')
    await page.goto(`${baseUrl}/admin/regions`)
    await page.click('[data-testid="region-manage-demo"]')
    await page.waitForURL(/\/admin\/regions\/.+/)

    await page.click('[data-testid="cc-owners-open-foxtrot"]')
    await expect(page.locator('[data-testid="cou-owners-modal"]')).toBeVisible()
    await page.fill('[data-testid="cou-owners-search"]', 'sasha')
    const assignBtn = page.locator('[data-testid^="cou-owners-assign-"]').first()
    await assignBtn.waitFor()
    await assignBtn.click()
    await expect(page.locator('[data-testid="cou-owners-list"]')).toContainText('Sasha Kumar')

    await page.locator('[data-testid^="cou-owners-revoke-"]').first().click()
    await expect(page.locator('[data-testid="cou-owners-modal"]')).toContainText('No owners yet')
    await page.click('[data-testid="cou-owners-close"]')
  })
})

test.describe('PM — budget authority from the assignment role (J2/J5)', () => {
  test('Priya (developer role, PM of CSL-AII) reaches the editor and appends a top-up', async ({ page }) => {
    await signIn(page, 'developer')
    await page.goto(`${baseUrl}/projects/CSL-AII`)
    await page.waitForLoadState('networkidle')
    await page.click('[data-testid="project-manage-open"]')
    await expect(page.locator('[data-testid="pm-manage-budget"]')).toBeVisible()
    await page.click('[data-testid="pm-manage-budget"]')
    await page.waitForURL(/\/allocations\//)
    await expect(page.locator('[data-testid="topup-log"]')).toBeVisible()
    await page.waitForLoadState('networkidle')

    await page.click('[data-testid="topup-toggle"]')
    await expect(page.locator('[data-testid="topup-form"]')).toBeVisible()
    await page.fill('[data-testid="topup-amount"]', '250.00')
    await page.fill('[data-testid="topup-from"]', '2026-08-01')
    await page.fill('[data-testid="topup-to"]', '2026-09-01')
    await page.fill('[data-testid="topup-reason"]', 'PM top-up via relationship gate (e2e)')
    const topupResp = page.waitForResponse(
      (r) => /\/topups$/.test(r.url()) && r.request().method() === 'POST',
    )
    await page.click('[data-testid="topup-submit"]')
    const resp = await topupResp
    expect(resp.status()).toBe(200)
  })

  test('a plain member has no Manage budget affordance', async ({ page }) => {
    await signIn(page, 'manager')
    await page.goto(`${baseUrl}/projects/NWB-CIB`)
    await expect(page.locator('[data-testid="project-dashboard"]')).toBeVisible()
    await expect(page.locator('[data-testid="pm-manage-budget"]')).toHaveCount(0)
  })
})
