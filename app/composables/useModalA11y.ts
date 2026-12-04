import { watch, nextTick, onBeforeUnmount, type ComponentPublicInstance, type Ref } from 'vue'

export function focusTarget(v: HTMLElement | ComponentPublicInstance | null | undefined): HTMLElement | null {
  if (!v) return null
  if (v instanceof HTMLElement) return v
  const el = (v as ComponentPublicInstance).$el
  return el instanceof HTMLElement ? el : null
}

export interface UseModalA11yOpts {
  isOpen: () => boolean
  dialogEl: Ref<HTMLElement | null>
  firstField?: Ref<HTMLElement | ComponentPublicInstance | null>
  onClose: () => void
  onOpen?: () => void
}

export function useModalA11y(opts: UseModalA11yOpts): void {
  let lastFocused: HTMLElement | null = null

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      opts.onClose()
      return
    }
    if (e.key === 'Tab' && opts.dialogEl.value) {
      const focusable = Array.from(
        opts.dialogEl.value.querySelectorAll<HTMLElement>(
          'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null)
      if (focusable.length === 0) return
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }

  watch(
    opts.isOpen,
    async (open) => {
      if (!import.meta.client) return
      if (open) {
        opts.onOpen?.()
        lastFocused = (document.activeElement as HTMLElement) ?? null
        document.addEventListener('keydown', onKeydown)
        await nextTick()
        focusTarget(opts.firstField?.value)?.focus()
      } else {
        document.removeEventListener('keydown', onKeydown)
        lastFocused?.focus()
        lastFocused = null
      }
    },
    { immediate: true },
  )

  onBeforeUnmount(() => {
    if (!import.meta.client) return
    document.removeEventListener('keydown', onKeydown)
    lastFocused?.focus()
    lastFocused = null
  })
}
