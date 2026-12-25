<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import {
  drawMarked,
  exportPicture,
  numberRadius,
  PICTURE_TOO_BIG,
  type CoverBox,
  type NumberMark,
  type PictureMarks,
} from '../../utils/feedback-picture'

const props = defineProps<{ source: HTMLCanvasElement; issues: boolean }>()
const emit = defineEmits<{ use: [Blob]; discard: [] }>()

type Item = { kind: 'box'; id: number } | { kind: 'number'; id: number }

const view = ref<HTMLCanvasElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const tool = ref<'cover' | 'number'>('cover')
const marks = ref<PictureMarks>({ boxes: [], numbers: [] })
const history = ref<PictureMarks[]>([])
const said = ref('')
const busy = ref(false)
const failed = ref<string | null>(null)
let nextId = 1
let lastStep = ''

const W = computed(() => props.source.width)
const H = computed(() => props.source.height)
const step = computed(() => Math.max(1, Math.round(W.value / 100)))

const copy = (m: PictureMarks): PictureMarks => ({ boxes: m.boxes.map((b) => ({ ...b })), numbers: m.numbers.map((n) => ({ ...n })) })
// why(invariant): a run of arrow keys on one mark is one step to undo.
function remember(run = '') {
  if (run && run === lastStep) return
  lastStep = run
  history.value.push(copy(marks.value))
}
function undo() {
  const before = history.value.pop()
  if (!before) return
  marks.value = before
  lastStep = ''
  said.value = 'Undone.'
}

const draw = () => {
  if (view.value) drawMarked(view.value, props.source, marks.value)
}
onMounted(() => {
  draw()
  stage.value?.parentElement?.querySelector<HTMLElement>('button')?.focus()
})
watch(marks, draw, { deep: true, flush: 'post' })

const clamp = (v: number, low: number, high: number) => Math.min(Math.max(v, low), Math.max(low, high))
const pc = (v: number, of: number) => `${(v / of) * 100}%`
const place = (b: CoverBox) =>
  `${Math.round((b.x / W.value) * 100)}% from the left, ${Math.round((b.y / H.value) * 100)}% from the top`

function addBox(b: Omit<CoverBox, 'id'>): number {
  remember()
  const id = nextId++
  marks.value.boxes.push({ id, ...b })
  return id
}
function addNumber(x: number, y: number): number {
  remember()
  const id = nextId++
  marks.value.numbers.push({ id, n: marks.value.numbers.length + 1, x, y })
  return id
}
async function focusMark(id: number) {
  await nextTick()
  stage.value?.querySelector<HTMLElement>(`[data-mark="${id}"]`)?.focus()
}

// why(invariant): a click from the keyboard or a screen reader has no pointer count; it places the mark, a pointer draws it on the picture.
function choose(which: 'cover' | 'number', ev: MouseEvent) {
  tool.value = which
  if (ev.detail !== 0) return
  if (which === 'cover') {
    const w = Math.round(W.value * 0.3)
    const h = Math.round(H.value * 0.1)
    void focusMark(addBox({ x: Math.round((W.value - w) / 2), y: Math.round((H.value - h) / 2), w, h }))
    said.value = 'Box placed in the middle. Arrow keys move it, Shift and arrow keys resize it, Delete removes it.'
  } else {
    void focusMark(addNumber(Math.round(W.value / 2), Math.round(H.value / 2)))
    said.value = `Number ${marks.value.numbers.length} placed in the middle. Arrow keys move it, Delete removes it.`
  }
}

function remove(item: Item) {
  remember()
  if (item.kind === 'box') marks.value.boxes = marks.value.boxes.filter((b) => b.id !== item.id)
  else marks.value.numbers = marks.value.numbers.filter((n) => n.id !== item.id).map((n, i) => ({ ...n, n: i + 1 }))
  said.value = item.kind === 'box' ? 'Box removed.' : 'Number removed.'
  stage.value?.closest<HTMLElement>('[data-testid="feedback-editor"]')?.querySelector<HTMLElement>('button')?.focus()
}

const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }

function onKey(ev: KeyboardEvent, item: Item) {
  if (ev.key === 'Delete' || ev.key === 'Backspace') {
    ev.preventDefault()
    remove(item)
    return
  }
  const dir = ARROWS[ev.key]
  if (!dir) return
  ev.preventDefault()
  const [dx, dy] = [dir[0] * step.value, dir[1] * step.value]
  const resize = ev.shiftKey && item.kind === 'box'
  remember(`${resize ? 'size' : 'move'}:${item.id}`)
  if (item.kind === 'number') {
    const n = marks.value.numbers.find((m) => m.id === item.id)!
    n.x = clamp(n.x + dx, 0, W.value)
    n.y = clamp(n.y + dy, 0, H.value)
    said.value = `Number ${n.n} at ${Math.round((n.x / W.value) * 100)}% from the left, ${Math.round((n.y / H.value) * 100)}% from the top.`
    return
  }
  const b = marks.value.boxes.find((m) => m.id === item.id)!
  if (resize) {
    b.w = clamp(b.w + dx, step.value, W.value - b.x)
    b.h = clamp(b.h + dy, step.value, H.value - b.y)
    said.value = `Box ${Math.round((b.w / W.value) * 100)}% wide, ${Math.round((b.h / H.value) * 100)}% high.`
  } else {
    b.x = clamp(b.x + dx, 0, W.value - b.w)
    b.y = clamp(b.y + dy, 0, H.value - b.h)
    said.value = `Box at ${place(b)}.`
  }
}

let drawing: { id: number; x: number; y: number } | null = null
function at(ev: PointerEvent): { x: number; y: number } {
  const r = stage.value!.getBoundingClientRect()
  return {
    x: clamp(Math.round(((ev.clientX - r.left) / (r.width || W.value)) * W.value), 0, W.value),
    y: clamp(Math.round(((ev.clientY - r.top) / (r.height || H.value)) * H.value), 0, H.value),
  }
}
function down(ev: PointerEvent) {
  if (ev.button !== 0) return
  ev.preventDefault()
  const p = at(ev)
  if (tool.value === 'number') {
    addNumber(p.x, p.y)
    said.value = `Number ${marks.value.numbers.length} placed.`
    return
  }
  ;(ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId)
  drawing = { id: addBox({ x: p.x, y: p.y, w: 0, h: 0 }), ...p }
}
function move(ev: PointerEvent) {
  if (!drawing) return
  const p = at(ev)
  const b = marks.value.boxes.find((m) => m.id === drawing!.id)
  if (!b) return
  Object.assign(b, { x: Math.min(p.x, drawing.x), y: Math.min(p.y, drawing.y), w: Math.abs(p.x - drawing.x), h: Math.abs(p.y - drawing.y) })
}
function up() {
  if (!drawing) return
  const b = marks.value.boxes.find((m) => m.id === drawing!.id)
  drawing = null
  // why(invariant): a click that never dragged draws nothing and leaves nothing to undo.
  if (b && (b.w < 3 || b.h < 3)) {
    marks.value = history.value.pop()!
    return
  }
  said.value = 'Box placed.'
}

const numberStyle = (n: NumberMark) => ({
  left: pc(n.x, W.value),
  top: pc(n.y, H.value),
  width: pc(numberRadius(W.value) * 2, W.value),
  aspectRatio: '1',
})

async function use() {
  busy.value = true
  failed.value = null
  try {
    emit('use', await exportPicture(props.source, marks.value))
  } catch {
    failed.value = PICTURE_TOO_BIG
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div data-testid="feedback-editor">
    <p class="text-sm text-carbon" data-testid="feedback-who-sees">
      {{ issues ? 'Your TokenScope admins and the people who build it see exactly this picture.' : 'Admins see exactly this picture.' }}
      Cover names and amounts they don't need.
    </p>
    <div class="mt-3 flex flex-wrap gap-2" role="group" aria-label="Edit the picture">
      <button
        v-for="t in (['cover', 'number'] as const)"
        :key="t"
        type="button"
        class="rounded-lg border px-3 py-1.5 text-xs font-bold focus-visible:outline-2 focus-visible:outline-brand-harmony"
        :class="tool === t ? 'border-brand-harmony bg-brand-harmony-sheer text-brand-harmony' : 'border-calm bg-white text-carbon hover:border-brand-harmony'"
        :aria-pressed="tool === t"
        :data-testid="`feedback-tool-${t}`"
        @click="choose(t, $event)"
      >
        {{ t === 'cover' ? 'Cover' : 'Number' }}
      </button>
      <UiButton size="sm" :disabled="!history.length" data-testid="feedback-undo" @click="undo">Undo</UiButton>
    </div>

    <div
      ref="stage"
      class="relative mt-3 touch-none select-none overflow-hidden rounded-lg border border-rule cursor-crosshair"
      data-testid="feedback-stage"
      @pointerdown="down"
      @pointermove="move"
      @pointerup="up"
      @pointercancel="up"
    >
      <canvas ref="view" :width="W" :height="H" class="block h-auto w-full" role="img" aria-label="The picture as it will be sent" />
      <button
        v-for="(b, i) in marks.boxes"
        :key="b.id"
        type="button"
        class="absolute focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony"
        :style="{ left: pc(b.x, W), top: pc(b.y, H), width: pc(b.w, W), height: pc(b.h, H) }"
        :aria-label="`Cover box ${i + 1}`"
        :data-mark="b.id"
        @pointerdown.stop
        @keydown="onKey($event, { kind: 'box', id: b.id })"
      />
      <button
        v-for="n in marks.numbers"
        :key="n.id"
        type="button"
        class="absolute -translate-x-1/2 -translate-y-1/2 rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony"
        :style="numberStyle(n)"
        :aria-label="`Number ${n.n}`"
        :data-mark="n.id"
        @pointerdown.stop
        @keydown="onKey($event, { kind: 'number', id: n.id })"
      />
    </div>
    <p class="sr-only" aria-live="polite" data-testid="feedback-said">{{ said }}</p>
    <p class="mt-2 text-[13px] text-carbon-2">Boxes are drawn into the picture on this computer. The picture without them is never sent.</p>
    <p v-if="failed" role="alert" class="mt-2 text-sm text-rag-red">{{ failed }}</p>
    <div class="mt-3 flex flex-wrap justify-end gap-2">
      <UiButton kind="ghost" data-testid="feedback-discard" @click="emit('discard')">Leave the picture out</UiButton>
      <UiButton kind="primary" :disabled="busy" data-testid="feedback-use" @click="use">Use this picture</UiButton>
    </div>
  </div>
</template>
