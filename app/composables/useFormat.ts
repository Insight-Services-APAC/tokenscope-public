import { dateTimeFormat } from '#shared/format/date-time-format'
import { getCurrentInstance } from 'vue'
import { CODEX_LABEL, CODEX_TOOL } from '#shared/usage/openai-surface'
import { toolLabel } from '#shared/usage/surface'
import { githubSurfaceAdapter } from '#shared/usage/github-surface'
import { microsoftSurfaceAdapter } from '#shared/usage/microsoft-surface'
import { formatMonthWords } from '#shared/format/month-words'

const EM_DASH = '—'

export interface FmtUsdOptions {
  whole?: boolean
}

export function fmtUsd(
  n: number | string | null | undefined,
  opts: FmtUsdOptions = {},
): string {
  if (n == null || n === '') return EM_DASH
  const v = Number(n)
  if (!Number.isFinite(v)) return EM_DASH
  const abs = (opts.whole ? USD_WHOLE : USD_CENTS).format(Math.abs(v))
  return `${v < 0 ? '-' : ''}$${abs}`
}

// why(perf): toLocaleString with options builds a new number formatter on every call, and Home formats every amount on it while hydrating; the two formats are built once.
const USD_CENTS = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const USD_WHOLE = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })
const OPENAI_CREDITS = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 })

export function fmtProviderDayAmount(usd: string | number, openaiCredits?: string | number): string {
  if (openaiCredits === undefined) return fmtUsd(usd)
  const credits = `${OPENAI_CREDITS.format(Number(openaiCredits))} OpenAI credits`
  return Number(usd) === 0 ? credits : `${fmtUsd(usd)} · ${credits}`
}

export function fmtTokens(n: number | string | null | undefined): string {
  if (n == null || n === '') return EM_DASH
  const v = Number(n)
  if (!Number.isFinite(v)) return EM_DASH
  const abs = Math.abs(v)
  if (abs >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (abs >= 1_000) return `${(v / 1_000).toFixed(1)}K`
  return String(v)
}

export function fmtDurationMs(ms: number | string | null | undefined): string {
  if (ms == null || ms === '') return EM_DASH
  const v = Number(ms)
  if (!Number.isFinite(v)) return EM_DASH
  if (Math.abs(v) < 1000) return `${Math.round(v)}ms`
  if (Math.abs(v) < 60_000) return `${(v / 1000).toFixed(1)}s`
  const total = Math.round(v / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const RENDER_NOW_STATE = '$srender-now'

interface RenderNowApp {
  payload: { state: Record<string, unknown> }
  hook: (name: 'app:suspense:resolve', fn: () => void) => unknown
}

// why(invariant): the server puts the now it renders with in the payload state (where useState keeps it), so the client's first render measures relative times from the same instant as the HTML; the client releases it once hydration ends.
export function installRenderNow(nuxtApp: RenderNowApp, serverNow: string | null): void {
  if (serverNow !== null) nuxtApp.payload.state[RENDER_NOW_STATE] = serverNow
  else nuxtApp.hook('app:suspense:resolve', () => { nuxtApp.payload.state[RENDER_NOW_STATE] = null })
}

function renderNowIso(): string | null {
  const nuxt = getCurrentInstance()?.appContext.config.globalProperties.$nuxt as { payload?: { state?: Record<string, unknown> } } | undefined
  const v = nuxt?.payload?.state?.[RENDER_NOW_STATE]
  return typeof v === 'string' ? v : null
}

export function fmtTimeAgo(iso: string | null | undefined, nowIso?: string | null): string {
  if (!iso) return EM_DASH
  const t = parseInstantMs(iso)
  if (!Number.isFinite(t)) return EM_DASH
  const now = nowIso ?? renderNowIso()
  const nowMs = now ? parseInstantMs(now) : NaN
  const ms = (Number.isFinite(nowMs) ? nowMs : Date.now()) - t
  const m = Math.round(ms / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  return `${d}d ago`
}

export function fmtUtcWeekdayDay(day: string): string {
  const ms = Date.parse(`${day}T00:00:00Z`)
  if (!Number.isFinite(ms)) return day
  return formatMonthWords('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }, ms).replace(',', '')
}

export function parseInstantMs(raw: string | null | undefined): number {
  if (!raw) return NaN
  const iso = /^\d{4}-\d{2}-\d{2} /.test(raw)
    ? raw.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')
    : raw
  return new Date(iso).getTime()
}

export function fmtInstant(
  iso: string | null | undefined,
  timeZone: string,
  opts: { seconds?: boolean } = {},
): string {
  if (!iso) return EM_DASH
  const t = parseInstantMs(iso)
  if (!Number.isFinite(t)) return EM_DASH
  return formatMonthWords('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    ...(opts.seconds ? { second: '2-digit' as const } : {}),
    timeZone,
  }, t)
}

function zoneParts(t: number, timeZone: string) {
  const day = formatMonthWords('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone }, t)
  const time = dateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(t)
  const key = dateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(t)
  return { day: day.replace(',', ''), time, key }
}

export function fmtSessionSpan(
  firstIso: string | null | undefined,
  lastIso: string | null | undefined,
  timeZone: string,
  opts: { utcLabel?: boolean } = {},
): string {
  const a = parseInstantMs(firstIso)
  const b = parseInstantMs(lastIso)
  if (!Number.isFinite(b)) return EM_DASH
  const start = zoneParts(Number.isFinite(a) ? a : b, timeZone)
  const end = zoneParts(b, timeZone)
  const suffix = opts.utcLabel ? ' UTC' : ''
  if (start.key === end.key) {
    return start.time === end.time
      ? `${start.day}, ${start.time}${suffix}`
      : `${start.day}, ${start.time} to ${end.time}${suffix}`
  }
  return `${start.day}, ${start.time} to ${end.day}, ${end.time}${suffix}`
}

export function fmtUtcDay(day: string | null | undefined, opts: { year?: boolean } = {}): string {
  if (!day) return EM_DASH
  const iso = day.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return day
  const ms = Date.parse(`${iso}T00:00:00Z`)
  if (!Number.isFinite(ms)) return day
  return formatMonthWords('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(opts.year ? { year: 'numeric' as const } : {}),
    timeZone: 'UTC',
  }, ms)
}

export function fmtUtcDayLong(day: string): string {
  const ms = Date.parse(`${day.slice(0, 10)}T00:00:00Z`)
  if (!Number.isFinite(ms)) return day
  return formatMonthWords('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }, ms)
}

export function fmtSpanDuration(firstIso: string | null | undefined, lastIso: string | null | undefined): string {
  const a = parseInstantMs(firstIso)
  const b = parseInstantMs(lastIso)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return EM_DASH
  const m = Math.round((b - a) / 60_000)
  if (m < 1) return 'under a minute'
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rest = m % 60
  return rest ? `${h} h ${rest} min` : `${h} h`
}

export interface FmtPctOptions {
  digits?: number
}

export function fmtPct(
  n: number | string | null | undefined,
  opts: FmtPctOptions = {},
): string {
  if (n == null || n === '') return EM_DASH
  const v = Number(n)
  if (!Number.isFinite(v)) return EM_DASH
  return `${(v * 100).toFixed(opts.digits ?? 0)}%`
}

export function fmtSharePct(p: number): string {
  if (!Number.isFinite(p)) return EM_DASH
  if (p > 0 && p < 0.01) return '<1%'
  if (p > 0.99 && p < 1) return '>99%'
  return `${Math.round(p * 100)}%`
}

export function signedPct(
  n: number | string | null | undefined,
  opts: FmtPctOptions = {},
): string {
  if (n == null || n === '') return EM_DASH
  const v = Number(n)
  if (!Number.isFinite(v)) return EM_DASH
  const sign = v >= 0 ? '+' : '-'
  return `${sign}${(Math.abs(v) * 100).toFixed(opts.digits ?? 0)}%`
}

const GITHUB_TOOL_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  githubSurfaceAdapter.lanes.flatMap((l) => l.tools.map((t) => [t, l.label])),
)

const MICROSOFT_TOOL_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  microsoftSurfaceAdapter.lanes.flatMap((l) => l.tools.map((t) => [t, l.label])),
)

export function clientMeta(tool: string): { icon: string; name: string } {
  const t = (tool || '').toLowerCase()
  if (t === CODEX_TOOL) return { icon: 'simple-icons:openai', name: CODEX_LABEL }
  const ms = MICROSOFT_TOOL_LABELS[t]
  if (ms) return { icon: 'logos:microsoft-icon', name: ms }
  const gh = GITHUB_TOOL_LABELS[t]
  if (gh) return { icon: 'logos:github-copilot', name: gh }
  if (t.includes('copilot') || t === 'cop') return { icon: 'logos:github-copilot', name: 'Copilot' }
  return { icon: 'logos:claude-icon', name: toolLabel(t) }
}

export function useFormat() {
  return { fmtUsd, fmtTokens, fmtTimeAgo, fmtPct, signedPct, clientMeta }
}
