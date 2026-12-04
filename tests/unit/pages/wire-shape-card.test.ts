import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const SRC = readFileSync(resolve(ROOT, 'app/pages/admin/diagnostics.vue'), 'utf8')
const TEMPLATE = SRC.slice(SRC.indexOf('<template>'))
const SCRIPT = SRC.slice(0, SRC.indexOf('<template>'))

const CARD_START = TEMPLATE.indexOf('data-testid="admin-diag-wire-shape"')
const CARD = TEMPLATE.slice(CARD_START, TEMPLATE.indexOf('</UiCard>', CARD_START))

const BADGE_FN = (() => {
  const start = SCRIPT.indexOf('function wireDriftBadge')
  expect(start).toBeGreaterThan(-1)
  return SCRIPT.slice(start, SCRIPT.indexOf('\n}', start))
})()

describe('wireDriftBadge names what was actually compared against', () => {
  it('derives the wording from the baseline provenance', () => {
    expect(BADGE_FN).toContain('provenance')
    expect(BADGE_FN).toContain('live-capture')
  })

  it('never hardcodes the comparison target in a label', () => {
    expect(BADGE_FN).not.toMatch(/'(matches|differs from) schema'/)
    expect(BADGE_FN).not.toMatch(/"(matches|differs from) schema"/)
  })
})

describe('the card states what it cannot see', () => {
  it('renders the unobservable-subtree note', () => {
    expect(CARD).toContain('s.unobservable')
    expect(CARD).toContain('Not observable in this mode')
  })

  it('renders absent-but-optional paths separately from drift', () => {
    expect(CARD).toContain('s.drift?.absentOptional')
    expect(CARD).toContain('Optional in our schema and absent here')
  })

  it('shows which rows a stored scan actually read', () => {
    expect(CARD).toContain('s.scan.filter')
  })

  it('renders the unfiltered counts, so a zero-row scan is readable', () => {
    expect(CARD).toContain('v-if="s.scan?.unfiltered"')
    expect(CARD).toContain('rowsForProvider')
    expect(CARD).toContain('rowsForEnterprise')
  })

  it('renders the two-step read bound the same way it renders the stored row cap', () => {
    expect(CARD).toContain('v-if="s.fetchBound"')
    expect(CARD).toContain('linksAvailable')
    expect(CARD).toContain('linesCapped')
  })
})
