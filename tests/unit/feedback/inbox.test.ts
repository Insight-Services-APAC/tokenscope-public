// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import DrawerBodyLines from '../../../app/components/inbox/DrawerBodyLines.vue'
import { drawerCopy } from '../../../app/components/inbox/drawer-copy'
import { variantForCategory } from '../../../app/components/inbox/types'
import { feedbackHref, type FeedbackNoticeFacts } from '../../../shared/schemas/feedback'

const ID = '9a1e0000-0000-4000-8000-000000000001'

describe('the answer in the Inbox', () => {
  it('shows the answer’s first lines, what was written, and a link to the drawer', () => {
    const body: FeedbackNoticeFacts = {
      line: 'Lena answered your feedback', href: feedbackHref(ID), wrote: 'Monday is low', answer: 'Complete now.', state: null,
      relatedEntityKind: 'feedback', relatedEntityId: ID,
    }
    const copy = drawerCopy({ category: 'feedback-answered', body: { ...body } }, 'UTC')!
    expect(variantForCategory('feedback-answered')).toBe('sections')
    expect(copy.sections.map((s) => s.text)).toEqual(['Complete now.', 'You wrote: “Monday is low”'])
    expect(copy.link).toEqual({ label: 'Open my feedback', to: `/?feedback=${ID}` })
  })

  it('says the same for each when several are answered', () => {
    const facts = { line: 'Lena answered your feedback', href: feedbackHref(ID), wrote: 'Monday is low', answer: 'Complete now.' }
    const w = mount(DrawerBodyLines, { props: { body: { lines: [{ facts }, { facts: { ...facts, answer: null } }] } }, global: { stubs: { NuxtLink: true } } })
    expect(w.findAll('[data-testid="drawer-line-note"]').map((n) => n.text())).toEqual(['“Complete now.”'])
    expect(w.findAll('[data-testid="drawer-line-wrote"]').map((n) => n.text())).toEqual(Array(2).fill('You wrote: “Monday is low”'))
  })
})
