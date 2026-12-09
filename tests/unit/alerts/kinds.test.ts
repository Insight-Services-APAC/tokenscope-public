import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ALERT_KINDS, ALERT_AUDIENCES, ALERT_MENUS, RETIRED_CATEGORIES, alertKind } from '../../../server/alerts/kinds'
import { INBOX_CATEGORY_INFO } from '../../../shared/inbox/categories'

const MODULE_SQL = ['0192_alert_module.sql', '0210_budget_alert_audiences.sql', '0237_budget_end_alert.sql']
  .map((f) => readFileSync(resolve(__dirname, '../../../drizzle/migrations', f), 'utf8'))
  .join('\n')
  .split('\n')
  .map((line) => line.replace(/--.*$/, ''))
  .join('\n')

describe('alert kinds', () => {
  it('each kind is declared once', () => {
    const names = ALERT_KINDS.map((k) => k.kind)
    expect(new Set(names).size).toBe(names.length)
  })

  it('an undeclared kind is refused, not passed through', () => {
    expect(() => alertKind('no-such-kind')).toThrow(/not declared/)
  })

  it('every audience a kind names is one the module knows, and the SQL implements it', () => {
    for (const k of ALERT_KINDS) expect(ALERT_AUDIENCES).toContain(k.audience)
    for (const a of new Set(ALERT_KINDS.map((k) => k.audience))) {
      expect(MODULE_SQL, `audience ${a} is not in migrations 0192, 0210 and 0237`).toContain(`'${a}'`)
    }
  })

  it('page kinds sit on real menu entries; inbox kinds have a plural title with {n}', () => {
    for (const k of ALERT_KINDS) {
      if (k.output === 'page') {
        expect(ALERT_MENUS).toContain(k.menu)
        if ('ownerMenu' in k && k.ownerMenu) expect(ALERT_MENUS).toContain(k.ownerMenu)
        if ('adminMenu' in k && k.adminMenu) expect(ALERT_MENUS).toContain(k.adminMenu)
      } else {
        expect(k.titleMany, k.kind).toContain('{n}')
      }
    }
  })

  it('an inbox kind is about the person (spec Q2) unless it is an AI budget alert for finance readers or a unit owner', () => {
    for (const k of ALERT_KINDS.filter((x) => x.output === 'inbox')) {
      const budget = k.kind.startsWith('ai-budget-')
      expect(budget ? ['finance-readers', 'unit-owner'] : ['self', 'project-people', 'project-managers'], k.kind).toContain(k.audience)
    }
  })

  it('no budget kind reaches region admins as anything but a count (spec Q3)', () => {
    for (const name of ['over-budget', 'budget-nearly-used']) {
      const k = alertKind(name)
      expect(k.output).toBe('page')
      expect(k.audience).toBe('project-managers-owners')
    }
  })

  it('every category the inbox shows is declared or retired, and every inbox kind has a label there', () => {
    const declared = new Set<string>(ALERT_KINDS.map((k) => k.kind))
    const retired = new Set<string>(RETIRED_CATEGORIES)
    for (const category of Object.keys(INBOX_CATEGORY_INFO)) {
      expect(declared.has(category) || retired.has(category), `${category} is neither declared nor retired`).toBe(true)
    }
    for (const k of ALERT_KINDS.filter((x) => x.output === 'inbox')) {
      expect(Object.keys(INBOX_CATEGORY_INFO), `${k.kind} has no inbox label`).toContain(k.kind)
    }
  })
})
