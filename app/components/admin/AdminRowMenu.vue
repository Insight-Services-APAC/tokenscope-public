<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'

export interface RowMenuItem {
  key: string
  label: string
  to?: string
  disabled?: boolean
  danger?: boolean
  title?: string
  testid?: string
  onSelect?: () => void
}

const props = defineProps<{
  items: RowMenuItem[]
  label: string
  testid?: string
  disabled?: boolean
}>()

const open = ref(false)
const buttonEl = ref<HTMLButtonElement | null>(null)
const menuEl = ref<HTMLElement | null>(null)
const pos = ref<{ top?: number; bottom?: number; right: number }>({ right: 0 })
const menuId = `row-menu-${Math.random().toString(36).slice(2, 10)}`

const shown = computed(() => props.items)

function itemEls(): HTMLElement[] {
  return menuEl.value ? [...menuEl.value.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')] : []
}

function place() {
  const r = buttonEl.value?.getBoundingClientRect()
  if (!r) return
  const right = Math.max(8, window.innerWidth - r.right)
  const below = window.innerHeight - r.bottom
  pos.value = below < 24 + shown.value.length * 36 && r.top > below
    ? { bottom: window.innerHeight - r.top + 4, right }
    : { top: r.bottom + 4, right }
}

function onOutside(e: Event) {
  const t = e.target as Node | null
  if (t && (menuEl.value?.contains(t) || buttonEl.value?.contains(t))) return
  close(false)
}
function onDismissGeometry() {
  close(false)
}

async function show(focusFirst: boolean) {
  if (props.disabled || shown.value.length === 0) return
  place()
  open.value = true
  document.addEventListener('pointerdown', onOutside, true)
  window.addEventListener('resize', onDismissGeometry)
  window.addEventListener('scroll', onDismissGeometry, true)
  await nextTick()
  if (focusFirst) itemEls()[0]?.focus()
}

function close(returnFocus: boolean) {
  if (!open.value) return
  open.value = false
  document.removeEventListener('pointerdown', onOutside, true)
  window.removeEventListener('resize', onDismissGeometry)
  window.removeEventListener('scroll', onDismissGeometry, true)
  if (returnFocus) buttonEl.value?.focus()
}

function toggle() {
  if (open.value) close(false)
  else void show(false)
}

function onButtonKey(e: KeyboardEvent) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    void show(true)
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    if (open.value) close(false)
    else void show(true)
  }
}
function onButtonKeyUp(e: KeyboardEvent) {
  if (e.key === ' ') e.preventDefault()
}

function onMenuKey(e: KeyboardEvent) {
  const els = itemEls()
  const i = els.indexOf(document.activeElement as HTMLElement)
  if (e.key === 'Escape') {
    e.preventDefault()
    close(true)
  } else if (e.key === 'Tab') {
    close(false)
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    els[(i + 1) % els.length]?.focus()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    els[(i - 1 + els.length) % els.length]?.focus()
  } else if (e.key === 'Home') {
    e.preventDefault()
    els[0]?.focus()
  } else if (e.key === 'End') {
    e.preventDefault()
    els[els.length - 1]?.focus()
  }
}

function select(item: RowMenuItem) {
  if (item.disabled) return
  close(true)
  item.onSelect?.()
}

onBeforeUnmount(() => close(false))
</script>

<template>
  <span class="inline-block text-left">
    <button
      ref="buttonEl"
      type="button"
      class="inline-flex items-center gap-1 px-2.5 py-1 text-sm font-semibold text-brand-harmony rounded-md hover:bg-brand-harmony-sheer/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-harmony disabled:opacity-50 disabled:cursor-not-allowed"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-controls="open ? menuId : undefined"
      :aria-label="label"
      :disabled="disabled"
      :data-testid="testid"
      @click="toggle"
      @keydown="onButtonKey"
      @keyup="onButtonKeyUp"
    >
      Actions
      <span aria-hidden="true" class="text-[10px]">▾</span>
    </button>
    <Teleport to="body">
      <div
        v-if="open"
        :id="menuId"
        ref="menuEl"
        role="menu"
        :aria-label="label"
        class="fixed z-50 min-w-[11rem] py-1 bg-white border border-calm-2 rounded-lg shadow-lg"
        :style="{ top: pos.top !== undefined ? `${pos.top}px` : undefined, bottom: pos.bottom !== undefined ? `${pos.bottom}px` : undefined, right: `${pos.right}px` }"
        :data-testid="testid ? `${testid}-menu` : undefined"
        @keydown="onMenuKey"
      >
        <template v-for="item in shown" :key="item.key">
          <NuxtLink
            v-if="item.to"
            :to="item.to"
            role="menuitem"
            tabindex="-1"
            class="block px-4 py-2 text-sm text-carbon hover:bg-brand-harmony-sheer/50 focus:bg-brand-harmony-sheer/50"
            :title="item.title"
            :data-testid="item.testid"
            @click="close(false)"
          >
            {{ item.label }}
          </NuxtLink>
          <button
            v-else
            type="button"
            role="menuitem"
            tabindex="-1"
            class="block w-full text-left px-4 py-2 text-sm hover:bg-brand-harmony-sheer/50 focus:bg-brand-harmony-sheer/50 disabled:opacity-50"
            :class="item.danger ? 'text-brand-hunger' : 'text-carbon'"
            :aria-disabled="item.disabled ? 'true' : undefined"
            :disabled="item.disabled"
            :title="item.title"
            :data-testid="item.testid"
            @click="select(item)"
          >
            {{ item.label }}
          </button>
        </template>
      </div>
    </Teleport>
  </span>
</template>
