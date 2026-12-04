import { onBeforeUnmount, onMounted, type Ref } from 'vue'

export const PRINT_CHART_WIDTH_PX = 640

export interface PrintFitChart {
  getWidth: () => number
  getHeight: () => number
  resize: (opts?: { width?: number | 'auto'; animation?: { duration: number } }) => void
  chart?: { getZr: () => { flush: () => void } }
  root?: HTMLElement
}

export function createChartPrintFit(getChart: () => PrintFitChart | null | undefined) {
  let resized = false
  let scaled: Element | null = null
  return {
    beforePrint() {
      const chart = getChart()
      if (!chart) return
      try {
        const width = chart.getWidth()
        const target = Math.min(width, PRINT_CHART_WIDTH_PX)
        if (width > target) {
          chart.resize({ width: target, animation: { duration: 0 } })
          resized = true
          chart.chart?.getZr().flush()
        }
        const svg = chart.root?.querySelector('svg')
        if (svg) {
          svg.setAttribute('viewBox', `0 0 ${target} ${chart.getHeight()}`)
          scaled = svg
        }
      } catch {
        // why(provider): vue-echarts throws until the chart has initialised; print what is there.
      }
    },
    afterPrint() {
      scaled?.removeAttribute('viewBox')
      scaled = null
      if (!resized) return
      resized = false
      try {
        // why(provider): resize({ width: 'auto' }) clears the pinned width; a plain resize() keeps it.
        getChart()?.resize({ width: 'auto' })
      } catch {
        // The chart went away during the print dialog: nothing to restore.
      }
    },
  }
}

export function useChartPrintFit(chart: Ref<PrintFitChart | null | undefined>) {
  const fit = createChartPrintFit(() => chart.value)
  onMounted(() => {
    window.addEventListener('beforeprint', fit.beforePrint)
    window.addEventListener('afterprint', fit.afterPrint)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('beforeprint', fit.beforePrint)
    window.removeEventListener('afterprint', fit.afterPrint)
  })
}
