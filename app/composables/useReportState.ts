import {
  computed,
  getCurrentInstance,
  inject,
  provide,
  type InjectionKey,
  type WritableComputedRef,
} from 'vue'
import { SPEND_LENSES, type SpendLens } from '#shared/usage/lens'
import {
  REPORT_SCOPES,
  LEGACY_REPORT_SCOPES,
  isLegacyReportScope,
  type ReportScope,
} from '#shared/reports/types'

export type { ReportScope }

export type ReportLane = SpendLens

const SCOPES: readonly ReportScope[] = REPORT_SCOPES
const LANES: readonly ReportLane[] = SPEND_LENSES
const MONTH_RE = /^\d{4}-\d{2}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
// why(security): the src token never authorises; the server maps it onto the caller's own grants and a scope they do not hold is a 403
// why(security): the axis is a display choice only; each report checks it against its own list and falls back to its default.
const AXIS_RE = /^[a-z][a-z-]{0,23}$/
const SRC_TOKEN_RE = /^(?:across|finance|cc:[\w.:-]+|region:[\w.:-]+)$/

export function isScopeSrcToken(v: string): boolean {
  return SRC_TOKEN_RE.test(v)
}

export const REPORT_STATE_KEYS = [
  'scope',
  'month',
  'from',
  'to',
  'lane',
  'src',
  'region',
  'ou',
  'cc',
  'axis',
] as const
export type ReportStateKey = (typeof REPORT_STATE_KEYS)[number]

export const WINDOW_STATE_KEYS: readonly ReportStateKey[] = ['month', 'from', 'to', 'src']

const OWNED_KEYS: InjectionKey<readonly ReportStateKey[]> = Symbol('tokenscope.reportStateKeys')

// why(invariant): inject does not see a provide made by the same component, so the page that provides its keys and reads the state in one setup is remembered here too; otherwise its own writes carry every key (a scope=region nobody asked for).
const keysOfInstance = new WeakMap<object, readonly ReportStateKey[]>()

export function provideReportStateKeys(keys: readonly ReportStateKey[]): void {
  provide(OWNED_KEYS, keys)
  const instance = getCurrentInstance()
  if (instance) keysOfInstance.set(instance, keys)
}

export interface ReportState {
  scope: ReportScope
  month: string | null
  from?: string | null
  to?: string | null
  lane?: ReportLane
  src?: string | null
  region: string | null
  ou: string | null
  cc: string | null
  axis?: string | null
}

function first(v: unknown): string | undefined {
  if (Array.isArray(v)) {
    const x = v[0]
    return typeof x === 'string' ? x : undefined
  }
  return typeof v === 'string' ? v : undefined
}

function isScope(v: string | undefined): v is ReportScope {
  return v != null && (SCOPES as readonly string[]).includes(v)
}

function isLane(v: string | undefined): v is ReportLane {
  return v != null && (LANES as readonly string[]).includes(v)
}

export function parseReportQuery(
  q: Record<string, unknown>,
  defaults: Partial<ReportState> = {},
): ReportState {
  const rawScope = first(q.scope)
  const legacy = rawScope != null && isLegacyReportScope(rawScope) ? LEGACY_REPORT_SCOPES[rawScope] : null
  const scope: ReportScope = legacy
    ? legacy.scope
    : isScope(rawScope)
      ? rawScope
      : (defaults.scope ?? 'region')

  const rawMonth = first(q.month)
  const month = rawMonth && MONTH_RE.test(rawMonth) ? rawMonth : (defaults.month ?? null)

  const rawFrom = first(q.from)
  const from = rawFrom && DATE_RE.test(rawFrom) ? rawFrom : (defaults.from ?? undefined)
  const rawTo = first(q.to)
  const to = rawTo && DATE_RE.test(rawTo) ? rawTo : (defaults.to ?? undefined)

  const rawLane = first(q.lane)
  const lane: ReportLane | undefined = isLane(rawLane) ? rawLane : defaults.lane

  const rawSrc = first(q.src)
  const src = rawSrc && isScopeSrcToken(rawSrc) ? rawSrc : (defaults.src ?? undefined)

  const rawAxis = first(q.axis)
  const axis = rawAxis && AXIS_RE.test(rawAxis) ? rawAxis : (defaults.axis ?? undefined)

  return {
    scope,
    month,
    from,
    to,
    lane,
    src,
    region: legacy?.region ?? first(q.region) ?? defaults.region ?? null,
    ou: first(q.ou) ?? defaults.ou ?? null,
    cc: first(q.cc) ?? defaults.cc ?? null,
    axis,
  }
}

export function hasLegacyScope(q: Record<string, unknown>): boolean {
  const raw = first(q.scope)
  return raw != null && isLegacyReportScope(raw)
}

export function buildReportQuery(state: ReportState): Record<string, string> {
  const out: Record<string, string> = { scope: state.scope }
  if (state.month) out.month = state.month
  if (state.from) out.from = state.from
  if (state.to) out.to = state.to
  if (state.lane === 'chargeback') out.lane = 'chargeback'
  if (state.src) out.src = state.src
  if (state.region) out.region = state.region
  if (state.ou) out.ou = state.ou
  if (state.cc) out.cc = state.cc
  if (state.axis) out.axis = state.axis
  return out
}

export interface UseReportState {
  state: import('vue').ComputedRef<ReportState>
  scope: WritableComputedRef<ReportScope>
  month: WritableComputedRef<string | null>
  from: WritableComputedRef<string | null>
  to: WritableComputedRef<string | null>
  lane: WritableComputedRef<ReportLane>
  src: WritableComputedRef<string | null>
  region: WritableComputedRef<string | null>
  ou: WritableComputedRef<string | null>
  cc: WritableComputedRef<string | null>
  axis: WritableComputedRef<string | null>
  isLegacyScope: import('vue').ComputedRef<boolean>
  patch: (p: Partial<ReportState>) => void
}

export function useReportState(defaults: Partial<ReportState> = {}): UseReportState {
  const route = useRoute()
  const router = useRouter()
  const instance = getCurrentInstance()
  const ownedKeys =
    (instance ? (keysOfInstance.get(instance) ?? inject(OWNED_KEYS, null)) : null) ?? REPORT_STATE_KEYS

  const state = computed(() => parseReportQuery(route.query as Record<string, unknown>, defaults))

  function patch(p: Partial<ReportState>) {
    const next: ReportState = { ...state.value, ...p }
    const all: Record<ReportStateKey, string | undefined> = {
      scope: next.scope,
      month: next.month ?? undefined,
      from: next.from ?? undefined,
      to: next.to ?? undefined,
      lane: next.lane === 'chargeback' ? 'chargeback' : undefined,
      src: next.src ?? undefined,
      region: next.region ?? undefined,
      ou: next.ou ?? undefined,
      cc: next.cc ?? undefined,
      axis: next.axis ?? undefined,
    }
    const owned: Record<string, string | undefined> = {}
    for (const key of ownedKeys) owned[key] = all[key]
    router.replace({ query: { ...route.query, ...owned } })
  }

  function writable<K extends keyof ReportState>(key: K): WritableComputedRef<ReportState[K]> {
    return computed({
      get: () => state.value[key],
      set: (v: ReportState[K]) => patch({ [key]: v } as Partial<ReportState>),
    })
  }

  function writableNullable(key: 'from' | 'to' | 'src' | 'axis'): WritableComputedRef<string | null> {
    return computed({
      get: () => state.value[key] ?? null,
      set: (v: string | null) => patch({ [key]: v } as Partial<ReportState>),
    })
  }

  const lane: WritableComputedRef<ReportLane> = computed({
    get: () => state.value.lane ?? 'usage',
    set: (v: ReportLane) => patch({ lane: v }),
  })

  return {
    state,
    scope: writable('scope') as WritableComputedRef<ReportScope>,
    month: writable('month'),
    from: writableNullable('from'),
    to: writableNullable('to'),
    lane,
    src: writableNullable('src'),
    region: writable('region'),
    ou: writable('ou'),
    cc: writable('cc'),
    axis: writableNullable('axis'),
    isLegacyScope: computed(() => hasLegacyScope(route.query as Record<string, unknown>)),
    patch,
  }
}
