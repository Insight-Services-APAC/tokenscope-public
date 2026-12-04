// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import AdminRowMenu, { type RowMenuItem } from '../../../app/components/admin/AdminRowMenu.vue'

const STUBS = { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }

function build(items: RowMenuItem[], extra: Record<string, unknown> = {}) {
  return mount(AdminRowMenu, {
    props: { items, label: 'Actions for Alpha', testid: 'm', ...extra },
    attachTo: document.body,
    global: { stubs: STUBS },
  })
}

const menu = () => document.body.querySelector<HTMLElement>('[role="menu"]')
const itemEls = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]

afterEach(() => {
  document.body.innerHTML = ''
})

describe('AdminRowMenu', () => {
  it('is closed until the button is pressed, and the button says what it opens', async () => {
    const w = build([{ key: 'a', label: 'Edit' }])
    const btn = w.get('[data-testid="m"]')
    expect(btn.attributes('aria-haspopup')).toBe('menu')
    expect(btn.attributes('aria-expanded')).toBe('false')
    expect(btn.attributes('aria-label')).toBe('Actions for Alpha')
    expect(menu()).toBeNull()
    await btn.trigger('click')
    expect(btn.attributes('aria-expanded')).toBe('true')
    expect(menu()).not.toBeNull()
    w.unmount()
  })

  it('runs the chosen item once, closes, and returns focus to the button', async () => {
    const onSelect = vi.fn()
    const w = build([{ key: 'a', label: 'Edit', onSelect, testid: 'm-edit' }, { key: 'b', label: 'End' }])
    await w.get('[data-testid="m"]').trigger('click')
    document.body.querySelector<HTMLElement>('[data-testid="m-edit"]')!.click()
    await flushPromises()
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(w.get('[data-testid="m"]').element)
    w.unmount()
  })

  it('offers only the items it is given, so an item that is not allowed is simply absent', async () => {
    const w = build([{ key: 'a', label: 'Edit' }, { key: 'b', label: 'End' }])
    await w.get('[data-testid="m"]').trigger('click')
    expect(itemEls().map((e) => e.textContent?.trim())).toEqual(['Edit', 'End'])
    w.unmount()
  })

  it('ArrowDown on the button opens it on the first item; arrows wrap; Escape closes and refocuses', async () => {
    const w = build([{ key: 'a', label: 'Edit' }, { key: 'b', label: 'End' }, { key: 'c', label: 'Delete', danger: true }])
    const btn = w.get('[data-testid="m"]')
    await btn.trigger('keydown', { key: 'ArrowDown' })
    await flushPromises()
    const els = itemEls()
    expect(document.activeElement).toBe(els[0])
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    expect(document.activeElement).toBe(els[2])
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(els[0])
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.activeElement).toBe(els[2])
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(btn.element)
    w.unmount()
  })

  it('Enter and Space on the button open it and move focus to the first item', async () => {
    for (const key of ['Enter', ' ']) {
      const w = build([{ key: 'a', label: 'Edit' }, { key: 'b', label: 'End' }])
      const btn = w.get('[data-testid="m"]')
      await btn.trigger('keydown', { key })
      await flushPromises()
      expect(menu()).not.toBeNull()
      expect(document.activeElement).toBe(itemEls()[0])
      w.unmount()
      document.body.innerHTML = ''
    }
  })

  it('a mouse click still opens it without stealing focus into the menu', async () => {
    const w = build([{ key: 'a', label: 'Edit' }])
    await w.get('[data-testid="m"]').trigger('click')
    await flushPromises()
    expect(menu()).not.toBeNull()
    expect(document.activeElement).not.toBe(itemEls()[0])
    w.unmount()
  })

  it('a press outside closes it', async () => {
    const w = build([{ key: 'a', label: 'Edit' }])
    await w.get('[data-testid="m"]').trigger('click')
    expect(menu()).not.toBeNull()
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await flushPromises()
    expect(menu()).toBeNull()
    w.unmount()
  })

  it('a link item is a link, and a disabled button is not focusable by the arrows', async () => {
    const w = build([
      { key: 'a', label: 'Budget', to: '/allocations/1' },
      { key: 'b', label: 'End', disabled: true },
    ])
    await w.get('[data-testid="m"]').trigger('click')
    expect(document.body.querySelector('a[role="menuitem"]')?.getAttribute('href')).toBe('/allocations/1')
    expect(document.body.querySelector<HTMLButtonElement>('button[role="menuitem"]')!.disabled).toBe(true)
    w.unmount()
  })

  it('with no items there is nothing to open', async () => {
    const w = build([])
    await w.get('[data-testid="m"]').trigger('click')
    expect(menu()).toBeNull()
    w.unmount()
  })
})
