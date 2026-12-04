// why(security): never returns a raw body; the key-name denylist and value-shape rules withhold identity, money and capability values.

export type JsonType = 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object'

export const IDENTITY_KEY_SUBSTRINGS = [
  'email',
  'login',
  'name',
  'user',
  'actor',
  'repo',
  'url',
  'id',
  'key',
  'token',
  'secret',
  'account',
  'handle',
  'principal',
  'owner',
  'subject',
  'assignee',
  'member',
  'workspace',
  'organization',
] as const

export const MONEY_KEY_SUBSTRINGS = [
  'amount',
  'cost',
  'price',
  'total',
  'spend',
  'charge',
  'credit',
  'balance',
] as const

export const CAPABILITY_KEY_SUBSTRINGS = [
  'link',
  'href',
  'signature',
] as const

export const SENSITIVE_KEY_SUBSTRINGS = [
  ...IDENTITY_KEY_SUBSTRINGS,
  ...MONEY_KEY_SUBSTRINGS,
  ...CAPABILITY_KEY_SUBSTRINGS,
] as const

export const DELIBERATELY_SURFACED_KEYS = ['data_refreshed_at'] as const

export const REDACTED_KEY_SEGMENT = '<redacted-key>'

export const MAX_DISTINCT_VALUES = 50

export type ValuesWithheldReason =
  | 'denylisted-key'
  | 'high-cardinality'
  | 'value-shape'
  | 'surfaced-elsewhere'

export interface PathStat {
  path: string
  types: JsonType[]
  present: number
  total: number
  childContexts: number
  nulls: number
  distinctValues?: string[]
  valuesWithheld?: ValuesWithheldReason
}

export interface ShapeSummary {
  itemsPath: string
  itemCount: number
  paths: PathStat[]
}

export interface BaselinePath {
  path: string
  types: JsonType[]
  presentRate: number | null
  defaulted?: boolean
}

export interface WireShapeBaseline {
  endpoint: string
  provenance: 'schema-derived' | 'live-capture'
  capturedAt: string | null
  note: string
  paths: BaselinePath[]
}

export interface TypeChange {
  path: string
  baseline: JsonType[]
  live: JsonType[]
  unexpected: JsonType[]
}

export interface PresenceMove {
  path: string
  baselineRate: number
  liveRate: number
  present: number
  total: number
}

export type DriftReport =
  | { status: 'no-baseline' }
  | { status: 'no-data'; note: string }
  | {
      status: 'match' | 'drift' | 'inconclusive'
      baseline: { provenance: WireShapeBaseline['provenance']; capturedAt: string | null; note: string }
      added: string[]
      removed: string[]
      absentOptional: string[]
      notObserved: string[]
      typeChanged: TypeChange[]
      presenceMoved: PresenceMove[]
    }

export const PRESENCE_DRIFT_THRESHOLD = 0.2

export function jsonType(v: unknown): JsonType {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  switch (typeof v) {
    case 'string':
      return 'string'
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    default:
      return 'object'
  }
}

export function pathSegments(path: string): string[] {
  return path
    .split('.')
    .map((s) => s.replace(/\[\]$/, ''))
    .filter((s) => s.length > 0)
}

export function isSensitivePath(path: string): boolean {
  const segments = pathSegments(path).map((s) => s.toLowerCase())
  return segments.some((seg) => SENSITIVE_KEY_SUBSTRINGS.some((bad) => seg.includes(bad)))
}

export function isDeliberatelySurfacedPath(path: string): boolean {
  const segments = pathSegments(path)
  const leaf = segments[segments.length - 1]?.toLowerCase()
  return leaf !== undefined && DELIBERATELY_SURFACED_KEYS.some((k) => k === leaf)
}

const EMAIL_SHAPED = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const URL_SHAPED = /^[a-z][a-z0-9+.-]*:\/\//i
const OPAQUE_MIN_LENGTH = 64

const ACCOUNTING_NEGATIVE = /^\((.*)\)$/
const CURRENCY_SYMBOL_LEADING = /^[$€£¥₹¤¢]\s*/
const CURRENCY_SYMBOL_TRAILING = /\s*[$€£¥₹¤¢]$/
const CURRENCY_CODE_LEADING = /^[A-Z]{3}\s*/
const CURRENCY_CODE_TRAILING = /\s*[A-Z]{3}$/
const NUMERIC_CORE = /^[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

export function isNumericShaped(raw: string): boolean {
  let s = raw.trim()
  const paren = ACCOUNTING_NEGATIVE.exec(s)
  if (paren) s = (paren[1] ?? '').trim()
  s = s.replace(CURRENCY_SYMBOL_LEADING, '').replace(CURRENCY_SYMBOL_TRAILING, '')
  s = s.replace(CURRENCY_CODE_LEADING, '').replace(CURRENCY_CODE_TRAILING, '').trim()
  return NUMERIC_CORE.test(s)
}

export function isSensitiveValue(v: string): boolean {
  if (v.length >= OPAQUE_MIN_LENGTH) return true
  if (EMAIL_SHAPED.test(v)) return true
  if (URL_SHAPED.test(v)) return true
  if (isNumericShaped(v)) return true
  return false
}

export function containerPathOf(path: string): string {
  if (path.endsWith('[]')) return path.slice(0, -2)
  const dot = path.lastIndexOf('.')
  return dot === -1 ? '' : path.slice(0, dot)
}

interface Accumulator {
  types: Set<JsonType>
  present: number
  nulls: number
  values: Set<string>
  sawString: boolean
  withheld?: ValuesWithheldReason
}

export function summariseShape(body: unknown, opts: { itemsPath: string }): ShapeSummary {
  const stats = new Map<string, Accumulator>()
  const containerVisits = new Map<string, number>()

  const statFor = (path: string): Accumulator => {
    let acc = stats.get(path)
    if (!acc) {
      acc = { types: new Set(), present: 0, nulls: 0, values: new Set(), sawString: false }
      stats.set(path, acc)
    }
    return acc
  }

  const pathRule = new Map<string, 'denylisted-key' | 'surfaced-elsewhere' | null>()
  const ruleFor = (path: string): 'denylisted-key' | 'surfaced-elsewhere' | null => {
    let rule = pathRule.get(path)
    if (rule === undefined) {
      rule = isSensitivePath(path)
        ? 'denylisted-key'
        : isDeliberatelySurfacedPath(path)
          ? 'surfaced-elsewhere'
          : null
      pathRule.set(path, rule)
    }
    return rule
  }

  const keySegment = new Map<string, string>()
  const segmentFor = (key: string): string => {
    let seg = keySegment.get(key)
    if (seg === undefined) {
      seg = isSensitiveValue(key) ? REDACTED_KEY_SEGMENT : key
      keySegment.set(key, seg)
    }
    return seg
  }

  const collectValue = (acc: Accumulator, path: string, value: string): void => {
    const rule = ruleFor(path)
    if (rule) {
      acc.withheld = rule
      return
    }
    if (acc.withheld === 'value-shape') return
    if (isSensitiveValue(value)) {
      acc.withheld = 'value-shape'
      acc.values.clear()
      return
    }
    if (acc.withheld === 'high-cardinality') return
    acc.values.add(value)
    if (acc.values.size > MAX_DISTINCT_VALUES) {
      acc.withheld = 'high-cardinality'
      acc.values.clear()
    }
  }

  const walk = (path: string, value: unknown): void => {
    const acc = statFor(path)
    const t = jsonType(value)
    acc.types.add(t)
    acc.present += 1
    if (t === 'null') {
      acc.nulls += 1
      return
    }
    if (t === 'string') {
      acc.sawString = true
      collectValue(acc, path, value as string)
      return
    }
    if (t === 'array') {
      const arr = value as unknown[]
      containerVisits.set(path, (containerVisits.get(path) ?? 0) + arr.length)
      for (const el of arr) walk(`${path}[]`, el)
      return
    }
    if (t === 'object') {
      containerVisits.set(path, (containerVisits.get(path) ?? 0) + 1)
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const seg = segmentFor(k)
        walk(path === '' ? seg : `${path}.${seg}`, v)
      }
    }
  }

  walk('', body)

  const paths: PathStat[] = []
  for (const [path, acc] of stats) {
    if (path === '') continue
    const total = containerVisits.get(containerPathOf(path)) ?? acc.present
    const stat: PathStat = {
      path,
      types: [...acc.types].sort(),
      present: acc.present,
      total,
      childContexts: containerVisits.get(path) ?? 0,
      nulls: acc.nulls,
    }
    if (acc.sawString) {
      if (acc.withheld) stat.valuesWithheld = acc.withheld
      else stat.distinctValues = [...acc.values].sort()
    }
    paths.push(stat)
  }
  paths.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  return {
    itemsPath: opts.itemsPath,
    itemCount: stats.get(opts.itemsPath)?.present ?? 0,
    paths,
  }
}

export type ParamPairs = Array<[string, string]>

export function redactRequestParams(params: ParamPairs): ParamPairs {
  return params.map(([k, v]): [string, string] => (isSensitivePath(k) ? [k, '<redacted>'] : [k, v]))
}

export function compareToBaseline(
  baseline: WireShapeBaseline | null,
  live: ShapeSummary,
  opts: { scopePrefix?: string } = {},
): DriftReport {
  if (!baseline) return { status: 'no-baseline' }

  const inScope = (path: string): boolean =>
    !opts.scopePrefix || path === opts.scopePrefix || path.startsWith(`${opts.scopePrefix}.`)

  const observed = new Map(live.paths.map((p) => [p.path, p]))

  const itemsContainer = containerPathOf(live.itemsPath)
  const containerStat = itemsContainer === '' ? undefined : observed.get(itemsContainer)
  if (
    live.itemCount === 0 &&
    containerStat !== undefined &&
    containerStat.types.includes('array') &&
    containerStat.childContexts === 0
  ) {
    return {
      status: 'no-data',
      note:
        `\`${itemsContainer}\` was observed and was an EMPTY array, so no path under it can be ` +
        'compared — an absent field and an empty sample are indistinguishable here. This is not ' +
        'evidence of drift.',
    }
  }

  const liveByPath = new Map(live.paths.filter((p) => inScope(p.path)).map((p) => [p.path, p]))
  const baselinePaths = baseline.paths.filter((p) => inScope(p.path))
  const baselineByPath = new Map(baselinePaths.map((p) => [p.path, p]))

  const added: string[] = []
  for (const p of liveByPath.keys()) if (!baselineByPath.has(p)) added.push(p)

  const removed: string[] = []
  const absentOptional: string[] = []
  const notObserved: string[] = []
  for (const b of baselinePaths) {
    if (liveByPath.has(b.path)) continue
    const container = containerPathOf(b.path)
    const containerObserved = container === '' || (observed.get(container)?.childContexts ?? 0) > 0
    if (!containerObserved) notObserved.push(b.path)
    else if (b.presentRate === null) absentOptional.push(b.path)
    else removed.push(b.path)
  }

  const typeChanged: TypeChange[] = []
  const presenceMoved: PresenceMove[] = []
  for (const b of baselinePaths) {
    const l = liveByPath.get(b.path)
    if (!l) continue
    const unexpected = l.types.filter((t) => !b.types.includes(t))
    if (unexpected.length > 0) {
      typeChanged.push({ path: b.path, baseline: [...b.types], live: [...l.types], unexpected })
    }
    if (b.presentRate !== null && l.total > 0) {
      const liveRate = l.present / l.total
      if (Math.abs(liveRate - b.presentRate) >= PRESENCE_DRIFT_THRESHOLD) {
        presenceMoved.push({
          path: b.path,
          baselineRate: b.presentRate,
          liveRate,
          present: l.present,
          total: l.total,
        })
      }
    }
  }

  const drifted =
    added.length > 0 || removed.length > 0 || typeChanged.length > 0 || presenceMoved.length > 0
  const status = drifted ? 'drift' : notObserved.length > 0 ? 'inconclusive' : 'match'

  return {
    status,
    baseline: { provenance: baseline.provenance, capturedAt: baseline.capturedAt, note: baseline.note },
    added: added.sort(),
    removed: removed.sort(),
    absentOptional: absentOptional.sort(),
    notObserved: notObserved.sort(),
    typeChanged,
    presenceMoved,
  }
}
