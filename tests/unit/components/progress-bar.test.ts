// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import UiPbar from '../../../app/components/ui/Pbar.vue'

const colour = (props: { pct: number; guide?: boolean }) => mount(UiPbar, { props }).find('[role="progressbar"] > div').classes().join(' ')

describe('the progress bar', () => {
  it('warns as a limit nears and passes', () => {
    expect(colour({ pct: 0.5 })).toContain('to-brand-harmony')
    expect(colour({ pct: 0.8 })).toContain('to-rag-amber')
    expect(colour({ pct: 3 })).toContain('to-rag-red')
  })

  it('never warns on a guide, however far past it', () => {
    for (const pct of [0.5, 0.8, 3]) expect(colour({ pct, guide: true })).toContain('to-brand-harmony')
  })

  it('follows its values when the page refreshes in place', async () => {
    const w = mount(UiPbar, { props: { pct: 3, guide: true } })
    const fill = w.find('[role="progressbar"] > div')
    await w.setProps({ guide: false })
    expect(fill.classes()).toContain('to-rag-red')
    await w.setProps({ pct: 0.5 })
    expect(fill.classes()).toContain('to-brand-harmony')
    expect(fill.attributes('style')).toContain('width: 50%')
    expect(w.attributes('aria-valuenow')).toBe('50')
  })
})
