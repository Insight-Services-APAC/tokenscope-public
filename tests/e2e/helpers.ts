import type { Page } from '@playwright/test'

export const baseUrl = process.env.BASE_URL || 'http://localhost:3450'

export type Persona = 'developer' | 'manager' | 'admin' | 'finance'

const LANDING_BY_PERSONA: Record<Persona, string> = {
  developer: '/',
  manager: '/reporting?scope=region',
  admin: '/admin',
  finance: '/reporting?scope=finance',
}

export async function signInAs(page: Page, persona: Persona): Promise<void> {
  await page.goto(`${baseUrl}/login`)
  await page.waitForLoadState('networkidle')
  await page.click(`[data-testid="persona-${persona}"]`)
  await page.waitForURL(`${baseUrl}${LANDING_BY_PERSONA[persona]}`)
}

export async function switchPersonaViaMenu(page: Page, persona: Persona): Promise<void> {
  await page.click('[data-testid="role-badge"]')
  await page.click(`[data-testid="menu-switch-${persona}"]`)
  await page.waitForURL(`${baseUrl}${LANDING_BY_PERSONA[persona]}`)
}
