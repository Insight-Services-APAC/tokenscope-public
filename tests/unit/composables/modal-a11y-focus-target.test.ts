// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import type { ComponentPublicInstance } from 'vue'
import { focusTarget } from '../../../app/composables/useModalA11y'

const asInstance = (root: unknown) => ({ $el: root }) as unknown as ComponentPublicInstance

describe('focusTarget', () => {
  it('returns a plain element unchanged', () => {
    const el = document.createElement('button')
    expect(focusTarget(el)).toBe(el)
  })

  it('resolves a component instance to its root element', () => {
    const el = document.createElement('button')
    expect(focusTarget(asInstance(el))).toBe(el)
  })

  it('returns something focusable, which the raw component ref is not', () => {
    const el = document.createElement('button')
    const instance = asInstance(el)
    expect(typeof (instance as unknown as { focus?: unknown }).focus).not.toBe('function')
    expect(typeof focusTarget(instance)?.focus).toBe('function')
  })

  it('returns null for a component with no element root', () => {
    expect(focusTarget(asInstance(document.createComment('v-if')))).toBeNull()
    expect(focusTarget(asInstance(document.createTextNode('x')))).toBeNull()
    expect(focusTarget(asInstance(undefined))).toBeNull()
  })

  it('returns null for null and undefined', () => {
    expect(focusTarget(null)).toBeNull()
    expect(focusTarget(undefined)).toBeNull()
  })
})
