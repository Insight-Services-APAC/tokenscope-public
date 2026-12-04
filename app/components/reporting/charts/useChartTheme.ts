import { onBeforeUnmount, onMounted, ref } from 'vue'
import { toolToVendor, type Vendor } from '#shared/usage/vendor'
import { VENDOR_LANE_COLORS } from '../../../composables/useChartScale'
import { FOLDED_LANE_ID } from './fold-lanes'

export const FALLBACK: Record<string, string> = {
  '--brand-hunger': '#d40e8c',
  '--brand-vision': '#5990f0',
  '--brand-harmony': '#582873',
  '--brand-zeal': '#4ec7ea',
  '--brand-heart': '#b01c87',
  '--carbon': '#3e332d',
  '--carbon-2': '#5a4d45',
  '--carbon-3': '#6b6059',
  '--calm': '#e0e0e0',
  '--calm-2': '#ececec',
  '--paper': '#fafaf8',
  '--white': '#ffffff',
  '--rag-red': '#b91c1c',
  '--rag-amber': '#a14a07',
  '--rag-green': '#137336',
  '--lane-claude': '#d40e8c',
  '--lane-claude-ai': '#3368c4',
  '--lane-claude-cowork': '#bd014a',
  '--lane-claude-office': '#a977c8',
  '--lane-claude-chrome': '#fd4057',
  '--lane-claude-design': '#1398b8',
  '--lane-claude-slack': '#7e4d9b',
  '--lane-claude-other': '#8a7e76',
  '--lane-copilot': '#5990f0',
  '--lane-copilot-agent': '#aa1282',
  '--lane-copilot-license': '#2e5fb7',
  '--lane-copilot-usage': '#1699bb',
  '--lane-copilot-unclassified': '#5a4d45',
  '--lane-other': '#bdbdbd',
  '--font-sans': "'Manrope', Arial, system-ui, sans-serif",
  '--shadow-card': '0 4px 24px rgba(88, 40, 115, 0.08)',
}

export type RagState = 'ok' | 'warn' | 'over'

export interface ProviderColors {
  'claude-code': string
  'copilot-cli': string
  other: string
}

export function useChartTheme() {
  const rev = ref(0)

  function readVar(name: string): string {
    void rev.value
    if (typeof document !== 'undefined') {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
      if (v) return v
    }
    return FALLBACK[name] ?? ''
  }

  function providerColors(): ProviderColors {
    return {
      'claude-code': readVar('--brand-hunger'),
      'copilot-cli': readVar('--brand-vision'),
      other: readVar('--carbon-3'),
    }
  }

  function laneColor(lane: Vendor): string | null {
    const token = /^var\((--[\w-]+)\)$/.exec(VENDOR_LANE_COLORS[lane] ?? '')?.[1]
    if (!token) return null
    return readVar(token) || null
  }

  function colorForKey(key: string): string {
    const p = providerColors()
    const k = (key || '').toLowerCase()
    if (k in VENDOR_LANE_COLORS) return laneColor(k as Vendor) ?? p.other
    if (k === FOLDED_LANE_ID) return readVar('--carbon-3') || p.other
    const lane = toolToVendor(k)
    if (lane !== 'other') return laneColor(lane) ?? p.other
    if (k.includes('claude')) return p['claude-code']
    if (k.includes('copilot')) return p['copilot-cli']
    return p.other
  }

  function magnitudeColor(): string {
    return readVar('--brand-vision')
  }

  function ragColor(state: RagState): string {
    if (state === 'over') return readVar('--rag-red')
    if (state === 'warn') return readVar('--rag-amber')
    return readVar('--rag-green')
  }

  function baseOption(opts: { tooltipTrigger?: 'axis' | 'item' } = {}): ECOption {
    const carbon = readVar('--carbon')
    const calm = readVar('--calm')
    const calm2 = readVar('--calm-2')
    const white = readVar('--white') || '#ffffff'
    const font = readVar('--font-sans')
    const shadow = readVar('--shadow-card')
    const trigger = opts.tooltipTrigger ?? 'item'

    return {
      textStyle: { color: carbon, fontFamily: font },
      animationDuration: 400,
      aria: { enabled: true },
      grid: { top: 16, right: 16, bottom: 24, left: 16, containLabel: true },
      tooltip: {
        trigger,
        backgroundColor: white,
        borderColor: calm,
        borderWidth: 1,
        padding: [8, 12],
        textStyle: { color: carbon, fontFamily: font, fontSize: 12 },
        extraCssText: `box-shadow: ${shadow || '0 4px 24px rgba(88,40,115,0.10)'}; border-radius: 8px;`,
        ...(trigger === 'axis'
          ? { axisPointer: { type: 'line' as const, lineStyle: { color: calm2, width: 1 } } }
          : {}),
      },
    }
  }

  let observer: MutationObserver | null = null
  onMounted(() => {
    rev.value++
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      observer = new MutationObserver(() => {
        rev.value++
      })
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme'],
      })
    }
  })
  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
  })

  return {
    rev,
    readVar,
    providerColors,
    colorForKey,
    magnitudeColor,
    ragColor,
    baseOption,
  }
}
