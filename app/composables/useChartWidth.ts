import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'

export const CHART_WIDTH = 720
const NARROWEST = 280

// why(invariant): a chart drawn 720 wide and scaled into a phone shows its text at half size, so on a narrow screen it is drawn at the width it has.
export function useChartWidth(box: Ref<HTMLElement | null>, widest = CHART_WIDTH): Ref<number> {
  const width = ref(Math.min(widest, CHART_WIDTH))
  let watcher: ResizeObserver | null = null
  onMounted(() => {
    if (!box.value || typeof ResizeObserver === 'undefined') return
    watcher = new ResizeObserver(([entry]) => {
      const w = Math.round(entry?.contentRect.width ?? 0)
      if (w > 0) width.value = Math.min(widest, Math.max(NARROWEST, w))
    })
    watcher.observe(box.value)
  })
  onBeforeUnmount(() => watcher?.disconnect())
  return width
}

export const chartFont = (width: number): number => (width < CHART_WIDTH ? 11 : 9)
