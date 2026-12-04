import { describe, it, expect } from 'vitest'
import { ADMIN_ALERT_MENUS, ALERT_MENU_PAGES } from '../../../shared/alerts/menus'
import { allAdminNavItems } from '../../../shared/nav/admin-nav'
import { OVERVIEW_ROWS, agoWords, dayWords, isFlowing, providerReadWords } from '../../../shared/admin/overview'

describe('Overview "Needs you" rows against the sidebar badges (issue 836)', () => {
  it('every admin menu that badges the sidebar has an Overview row, so the two can never disagree', () => {
    for (const m of ADMIN_ALERT_MENUS) expect(OVERVIEW_ROWS[m], `no Overview row for ${m}`).toBeDefined()
  })

  it('every row sends the admin to the page its list is on, which is a tab in the sidebar', () => {
    const tabs = allAdminNavItems().map((i) => i.to)
    for (const m of ADMIN_ALERT_MENUS) {
      const path = ALERT_MENU_PAGES[m].to.split('?')[0]!
      expect(tabs, `${m} -> ${path}`).toContain(path)
    }
  })

  it('a row reads as a count in words, singular and plural', () => {
    expect(OVERVIEW_ROWS['admin-project-requests']!.label(1)).toBe('1 project request waiting')
    expect(OVERVIEW_ROWS['admin-project-requests']!.label(3)).toBe('3 project requests waiting')
    expect(OVERVIEW_ROWS['admin-providers']!.label(1)).toBe('1 provider check needs attention')
  })
})

describe('the flow facts', () => {
  const now = '2026-11-25T10:00:00.000Z'
  const fresh = '2026-11-25T09:30:00.000Z'

  it('"ago" is measured from the server reading time', () => {
    expect(agoWords('2026-11-25T09:56:00.000Z', now)).toBe('4 min ago')
    expect(agoWords('2026-11-25T09:00:00.000Z', now)).toBe('1 h ago')
    expect(agoWords('2026-11-20T10:00:00.000Z', now)).toBe('5 days ago')
    expect(agoWords(null, now)).toBe('never')
    expect(agoWords(now, now)).toBe('just now')
  })

  it('a UTC day is worded without converting it', () => {
    expect(dayWords('2026-11-24')).toBe('24 Nov')
    expect(dayWords('2026-01-02')).toBe('2 Jan')
  })

  it('says never only when nothing was pulled, and counts the sources when some were', () => {
    const none = { lastGoodRead: null, sourcesExpected: 2, sourcesPulled: 0, newestPull: null }
    const some = { lastGoodRead: null, sourcesExpected: 3, sourcesPulled: 2, newestPull: fresh }
    const all = { lastGoodRead: fresh, sourcesExpected: 3, sourcesPulled: 3, newestPull: fresh }
    expect(providerReadWords(none, now)).toBe('no pull recorded yet')
    expect(providerReadWords(some, now)).toMatch(/^2 of 3 sources pulled, the latest /)
    expect(providerReadWords(all, now)).toBe(agoWords(fresh, now))
  })

  it('is flowing only when usage and every provider read are recent', () => {
    expect(isFlowing(now, fresh, [{ lastGoodRead: fresh }])).toBe(true)
    expect(isFlowing(now, fresh, [])).toBe(true)
    expect(isFlowing(now, null, [])).toBe(false)
    expect(isFlowing(now, '2026-11-25T03:00:00.000Z', [])).toBe(false)
    expect(isFlowing(now, fresh, [{ lastGoodRead: null }])).toBe(false)
    expect(isFlowing(now, fresh, [{ lastGoodRead: '2026-11-23T10:00:00.000Z' }])).toBe(false)
  })
})
