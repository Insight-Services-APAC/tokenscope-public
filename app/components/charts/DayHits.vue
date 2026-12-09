<script setup lang="ts">
import { computed, ref } from 'vue'

interface DayHit {
  day: string
  label: string
  x: number
  width: number
}

const props = defineProps<{
  hits: DayHit[]
  y: number
  height: number
  openDay?: string | null
}>()
const emit = defineEmits<{ select: [day: string] }>()

const active = ref<string | null>(null)
const rects = ref<Record<string, SVGRectElement | null>>({})

const tabStop = computed(() => {
  const has = (day: string | null | undefined) => props.hits.some((h) => h.day === day)
  if (has(active.value)) return active.value
  if (has(props.openDay)) return props.openDay
  return props.hits[props.hits.length - 1]?.day ?? null
})
const tabbable = (i: number) => props.hits[i]?.day === tabStop.value

function move(i: number) {
  const hit = props.hits[Math.min(props.hits.length - 1, Math.max(0, i))]
  if (!hit) return
  active.value = hit.day
  rects.value[hit.day]?.focus()
}

function onKey(e: KeyboardEvent, i: number, day: string) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    emit('select', day)
  } else if (e.key === 'ArrowRight') {
    e.preventDefault()
    move(i + 1)
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    move(i - 1)
  } else if (e.key === 'Home') {
    e.preventDefault()
    move(0)
  } else if (e.key === 'End') {
    e.preventDefault()
    move(props.hits.length - 1)
  }
}
</script>

<template>
  <g role="group" aria-label="Days, open one to see its sessions. Use the left and right arrow keys to move between days." data-testid="day-hits">
    <rect
      v-for="(h, i) in hits"
      :key="h.day"
      :ref="(el) => (rects[h.day] = el as SVGRectElement | null)"
      :x="h.x" :y="y" :width="h.width" :height="height"
      fill="transparent"
      class="day-hit"
      style="pointer-events: none"
      role="button"
      :tabindex="tabbable(i) ? 0 : -1"
      :aria-label="h.label"
      :aria-pressed="openDay === h.day"
      :data-testid="`day-hit-${h.day}`"
      :data-day="h.day"
      @click.stop="emit('select', h.day)"
      @focus="active = h.day"
      @keydown="onKey($event, i, h.day)"
    />
  </g>
</template>

<style scoped>
.day-hit:focus-visible {
  outline: 2px solid var(--brand-harmony);
  outline-offset: -2px;
}
</style>
