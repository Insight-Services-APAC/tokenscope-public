// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { HELP_TERMS, HELP_WHAT_HAPPENS } from '../../../shared/help/using-tokenscope'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'
import { HELP_ALERTS_INTRO, HELP_ALERT_COUNTS, HELP_ALERT_INBOX } from '../../../shared/help/alerts'
import { ALERT_KINDS } from '../../../shared/alerts/kinds'
import { HELP_PREVIEW_TERMS, previewHelpTerms } from '../../../shared/help/preview-terms'
import { PREVIEW_FEATURES } from '../../../shared/preview-features'

const entries = [...HELP_TERMS, ...HELP_WHAT_HAPPENS]
const everyBody = entries.flatMap((e) => e.body)
const wiki = readFileSync('docs/wiki/Using-TokenScope.md', 'utf8')

describe('How TokenScope works (#604)', () => {
  it('covers the agreed terms and situations', () => {
    expect(HELP_TERMS.map((t) => t.id)).toEqual([
      'session', 'device', 'provider-recorded-day', 'unallocated', 'allowance', 'budget',
      'business-unit', 'usage', 'chargeback', 'estimated', 'dismissed',
      'not-the-providers-number', 'estimated-figures', 'not-settled-yet', 'utc-days',
    ])
    expect(HELP_WHAT_HAPPENS).toHaveLength(6)
  })

  it('keeps usage and the bill apart in the "not the provider\'s number" answer, with one worked example each', () => {
    for (const id of ['not-the-providers-number', 'estimated-figures', 'not-settled-yet', 'utc-days']) {
      const e = HELP_TERMS.find((t) => t.id === id)!
      expect(e.body.length, id).toBe(2)
      expect(e.body[1], id).toMatch(/^For example,/)
    }
    const bill = HELP_TERMS.find((t) => t.id === 'not-the-providers-number')!.body.join(' ')
    expect(bill).toContain('Usage is what your tools did')
    expect(bill).toContain('Chargeback is what the provider bills')
  })

  it('every info dot that links to Help points at an anchor the page really has', () => {
    const anchors = new Set([
      ...HELP_TERMS.map((e) => e.id),
      ...HELP_WHAT_HAPPENS.map((e) => e.id),
      ...[...HELP_ALERT_COUNTS, ...HELP_ALERT_INBOX].map((e) => e.id),
      ...PREVIEW_FEATURES.flatMap((f) => HELP_PREVIEW_TERMS[f]).map((e) => e.id),
    ])
    const sources = [
      'app/components/me/LensDisclosure.vue',
      'app/components/activity/DetailDrawer.vue',
      'app/pages/usage/index.vue',
      'app/pages/projects/index.vue',
      'app/pages/projects/[code].vue',
      'app/components/reporting/cost-centre/CcDrill.vue',
    ]
    const linked: string[] = []
    for (const f of sources) {
      for (const m of readFileSync(f, 'utf8').matchAll(/to="\/help#([a-z0-9-]+)"/g)) linked.push(m[1]!)
    }
    expect(linked.length).toBeGreaterThanOrEqual(5)
    for (const id of linked) expect(anchors.has(id), id).toBe(true)
    for (const id of ['not-the-providers-number', 'estimated-figures', 'utc-days']) expect(linked).toContain(id)
  })

  it('every anchor is unique', () => {
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length)
  })

  it('the wiki page carries every term and sentence verbatim', () => {
    for (const e of entries) {
      expect(wiki).toContain(`### ${e.term}`)
      for (const b of e.body) expect(wiki).toContain(b)
    }
  })

  it('has no em dash, role code or retired noun', () => {
    for (const text of [...everyBody, ...entries.map((e) => e.term)]) {
      expect(text).not.toContain('—')
      expect(text).not.toMatch(/platform-admin|global-finops|cost cent/i)
    }
    expect(wiki).not.toContain('—')
  })

  it('both wiki sidebars link the page', () => {
    const sidebars = PUBLIC_SNAPSHOT ? ['docs/wiki/_Sidebar.md'] : ['docs/wiki/_Sidebar.md', 'docs/wiki/_Sidebar.public.md']
    for (const f of sidebars) {
      expect(readFileSync(f, 'utf8')).toContain('(Using-TokenScope.md)')
    }
  })

  it('the alert section covers every declared kind except previews, and the wiki carries it verbatim', () => {
    const alerts = [...HELP_ALERT_COUNTS, ...HELP_ALERT_INBOX]
    const published = ALERT_KINDS.filter((k) => !('preview' in k))
    expect(published.length).toBeLessThan(ALERT_KINDS.length)
    expect(alerts.map((a) => a.term).sort()).toEqual(published.map((k) => k.label).sort())
    for (const k of ALERT_KINDS.filter((x) => 'preview' in x)) expect(wiki).not.toContain(k.label)
    for (const b of HELP_ALERTS_INTRO) expect(wiki).toContain(b)
    for (const a of alerts) {
      expect(wiki).toContain(`#### ${a.term}`)
      for (const b of a.body) expect(wiki).toContain(b)
      for (const text of [a.term, ...a.body]) {
        expect(text).not.toContain('—')
        expect(text).not.toMatch(/platform-admin|global-finops|cost cent/i)
      }
    }
    expect(new Set([...entries, ...alerts].map((e) => e.id)).size).toBe(entries.length + alerts.length)
  })

  it('a preview\'s words are listed only for a feature that is on, and stay out of the wiki', () => {
    expect(previewHelpTerms([])).toEqual([])
    expect(previewHelpTerms(['m365-copilot']).map((e) => e.term)).toEqual([
      'Microsoft 365 Copilot credits',
      'Microsoft 365 Copilot sessions',
      'Microsoft 365 Copilot limit',
    ])
    expect(previewHelpTerms(['ai-budget']).map((e) => e.term)).toEqual([
      'Assignment',
      'Default project',
      'Counts towards',
      'Not on a project',
      "Can't be changed",
    ])
    expect(previewHelpTerms(['no-such-feature', 'ai-budget'])).toEqual(HELP_PREVIEW_TERMS['ai-budget'])
    const preview = PREVIEW_FEATURES.flatMap((f) => HELP_PREVIEW_TERMS[f])
    expect(new Set([...entries, ...preview].map((e) => e.id)).size).toBe(entries.length + preview.length)
    for (const e of preview) {
      expect(wiki).not.toContain(`### ${e.term}`)
      for (const b of e.body) expect(wiki).not.toContain(b)
      for (const text of [e.term, ...e.body]) {
        expect(text).not.toContain('—')
        expect(text).not.toMatch(/platform-admin|platform admin|global-finops|cost cent/i)
      }
    }
  })

  it('the help page lists them from the capabilities the server gives, not from a guess', () => {
    const page = readFileSync('app/pages/help.vue', 'utf8')
    expect(page).toContain("previewHelpTerms(capabilities.value?.features ?? [])")
    expect(page).toContain("'/api/v1/me/capabilities'")
    expect(page).toContain('v-for="t in terms"')
  })

  it('the menu and footer link to /help from every layout', () => {
    expect(readFileSync('app/components/nav/AppHeader.vue', 'utf8')).toContain('to="/help"')
    expect(readFileSync('app/components/nav/AppFooter.vue', 'utf8')).toContain('to="/help"')
  })
})
