<script setup lang="ts">
import { computed, ref } from 'vue'

// why(invariant): one tab stop for a whole chart; the arrow keys walk its points, and each point says its own values.
const props = withDefaults(defineProps<{ lines: ReadonlyArray<readonly string[]>; clickable?: boolean; selected?: number | null; along?: 'cells' | 'line'; inside?: boolean }>(), {
  clickable: false,
  selected: null,
  along: 'cells',
  inside: false,
})
const emit = defineEmits<{ select: [index: number] }>()

const active = ref<number | null>(null)
const stop = ref<number | null>(null)
const root = ref<HTMLElement | null>(null)
const tabStop = computed(() => Math.min(stop.value ?? props.selected ?? props.lines.length - 1, props.lines.length - 1))
const centre = computed(() => (active.value === null ? 0 : ((active.value + (props.along === 'line' ? 1 : 0.5)) / props.lines.length) * 100))
// why(invariant): a line's point n sits at n/count, a column in the middle of its cell; each point's area is centred on where it is drawn.
const grow = (i: number) => (props.along === 'cells' ? 1 : 1 + (i === 0 ? 0.5 : 0) - (i === props.lines.length - 1 ? 0.5 : 0))

function focus(index: number) {
  const at = Math.max(0, Math.min(props.lines.length - 1, index))
  ;(root.value?.children[at] as HTMLElement | undefined)?.focus()
}

function onKey(event: KeyboardEvent, index: number) {
  const to = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: props.lines.length - 1 }[event.key]
  if (to !== undefined) {
    event.preventDefault()
    focus(to)
  } else if (event.key === 'Escape') active.value = null
}

function onFocus(index: number) {
  active.value = index
  stop.value = index
}
</script>

<template>
  <div class="absolute inset-0" @pointerleave="active = null">
    <div ref="root" class="flex h-full">
      <component
        :is="clickable ? 'button' : 'span'"
        v-for="(point, i) in lines"
        :key="i"
        :type="clickable ? 'button' : undefined"
        :role="clickable ? undefined : 'img'"
        class="h-full min-w-0 basis-0 rounded-sm focus-visible:outline-2"
        :style="{ flexGrow: grow(i) }"
        :class="[clickable ? 'cursor-pointer' : '', selected === i ? 'bg-brand-harmony/10' : '']"
        :tabindex="i === tabStop ? 0 : -1"
        :aria-label="point.join(', ')"
        :aria-pressed="clickable && selected !== null ? selected === i : undefined"
        @pointerenter="active = i"
        @focus="onFocus(i)"
        @blur="active = null"
        @keydown="onKey($event, i)"
        @click="clickable && emit('select', i)"
      />
    </div>
    <div
      v-if="active !== null && lines[active]"
      class="pointer-events-none absolute z-10 w-max max-w-56 rounded-lg bg-carbon px-3 py-1.5 text-[13px] font-semibold text-white"
      :class="inside ? 'top-0' : 'bottom-full mb-1'"
      :style="{ left: `${centre}%`, transform: `translateX(-${centre}%)` }"
      aria-hidden="true"
    >
      <div v-for="(line, n) in lines[active]" :key="n">{{ line }}</div>
    </div>
  </div>
</template>
