import { nextTick, ref } from 'vue'

export function useDayPanel() {
  const openDay = ref<string | null>(null)
  const chartEl = ref<HTMLElement | null>(null)

  function open(day: string) {
    openDay.value = day
  }

  async function close() {
    const day = openDay.value
    openDay.value = null
    await nextTick()
    chartEl.value?.querySelector<HTMLElement>(`[data-day="${day}"]`)?.focus()
  }

  return { openDay, chartEl, open, close }
}
