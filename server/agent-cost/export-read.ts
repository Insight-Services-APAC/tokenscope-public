import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { isRealUtcDay } from '../../shared/schemas/activity'
import type { BlobFailure, BlobReader, BlobEntry } from './blob'
import { csvRows } from './csv'

export type ExportOutcome<T> = { kind: 'ok'; value: T } | BlobFailure | { kind: 'schema'; detail: string }

export interface ExportRun {
  monthFrom: string
  monthTo: string
  exportFolder: string
  runDir: string
  runId: string
  runAt: string | null
  windowEnd: string | null
  partNames: string[]
  fileFormat: string | null
}

export interface AgentDay {
  day: string
  foundryResource: string
  name: string
  costUsd: string | null
  costBilling: string
  billingCurrency: string
}

export interface RunAggregate {
  rows: AgentDay[]
  rowsRead: number
  rowsTagged: number
  malformedRows: number
  firstMalformedDay: string | null
}

const MONTH_FOLDER = /^(\d{4})(\d{2})(\d{2})-(\d{4})(\d{2})(\d{2})$/
const MANIFEST_MAX_BYTES = 8 * 1024 * 1024
const MS_DAY = 86_400_000

const iso = (y: string, m: string, d: string) => `${y}-${m}-${d}`

export function parseMonthFolder(segment: string): { from: string; to: string } | null {
  const m = MONTH_FOLDER.exec(segment)
  if (!m) return null
  const from = iso(m[1]!, m[2]!, m[3]!)
  const to = iso(m[4]!, m[5]!, m[6]!)
  return isRealUtcDay(from) && isRealUtcDay(to) && from <= to ? { from, to } : null
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

// why(provider): Microsoft states an export can lag a day by up to 24 hours, so a day counts as delivered once a run started 24 hours after it ended.
export function lastDeliveredDay(runAtMs: number): string {
  return utcDay(runAtMs - 2 * MS_DAY)
}

export function runDelivered(run: Pick<ExportRun, 'monthFrom' | 'monthTo' | 'runAt' | 'windowEnd'>): string | null {
  if (!run.runAt) return null
  const at = Date.parse(run.runAt)
  if (!Number.isFinite(at)) return null
  const cands = [run.monthTo, lastDeliveredDay(at)]
  if (run.windowEnd) cands.push(run.windowEnd)
  const through = cands.sort()[0]!
  return through >= run.monthFrom ? through : null
}

const nextMonthStart = (day: string) => {
  const d = new Date(`${day}T00:00:00Z`)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
}

type DeliveryRun = Pick<ExportRun, 'monthFrom' | 'monthTo' | 'runAt' | 'windowEnd'> & { exportFolder?: string }

// why(invariant): an export that stopped running (a deleted or disabled export, an old scope) must not hold delivery back forever, so only exports that ran within this window of the newest run anywhere count.
export const ACTIVE_EXPORT_WINDOW_MS = 3 * MS_DAY

export interface Delivery {
  through: string | null
  stopped: { exportFolder: string; lastRunDay: string }[]
}

const dayBefore = (day: string) => utcDay(Date.parse(`${day}T00:00:00Z`) - MS_DAY)

const timeOf = (runAt: string | null) => {
  const t = runAt ? Date.parse(runAt) : NaN
  return Number.isFinite(t) ? t : null
}

// why(invariant): delivered_through only runs on while each month before it is complete, so a missing or part-covered earlier month is never reported as delivered. `holds` maps a month's first day to the earliest day a tagged row that could not be read may belong to: delivery stops the day before.
export function deliveryOf(runs: ReadonlyArray<DeliveryRun>, holds: ReadonlyMap<string, string> = new Map()): Delivery {
  const folderOf = (r: DeliveryRun) => r.exportFolder ?? ''
  const latest = new Map<string, number | null>()
  let latestAll: number | null = null
  for (const r of runs) {
    const t = timeOf(r.runAt)
    const prev = latest.get(folderOf(r))
    latest.set(folderOf(r), t !== null && (prev == null || t > prev) ? t : (prev ?? null))
    if (t !== null && (latestAll === null || t > latestAll)) latestAll = t
  }
  const active = new Set<string>()
  const stopped: Delivery['stopped'] = []
  for (const [folder, t] of latest) {
    if (t === null || latestAll === null || t >= latestAll - ACTIVE_EXPORT_WINDOW_MS) active.add(folder)
    else stopped.push({ exportFolder: folder, lastRunDay: utcDay(t) })
  }
  stopped.sort((a, b) => a.exportFolder.localeCompare(b.exportFolder))

  const kept = runs.filter((r) => active.has(folderOf(r)))
  const firstMonth = new Map<string, string>()
  const months = new Map<string, { monthFrom: string; monthTo: string; byExport: Map<string, string | null> }>()
  for (const run of kept) {
    const f = folderOf(run)
    const fm = firstMonth.get(f)
    if (fm === undefined || run.monthFrom < fm) firstMonth.set(f, run.monthFrom)
    const m = months.get(run.monthFrom) ?? { monthFrom: run.monthFrom, monthTo: run.monthTo, byExport: new Map() }
    const d = runDelivered(run)
    const prev = m.byExport.get(f)
    // why(invariant): a month is delivered only as far as its least-delivered run of one export, so a lagging run holds the month back.
    m.byExport.set(f, prev === undefined ? d : prev === null || d === null ? null : prev < d ? prev : d)
    months.set(run.monthFrom, m)
  }
  const ordered = [...months.values()].sort((a, b) => a.monthFrom.localeCompare(b.monthFrom))
  let through: string | null = null
  let expected: string | null = null
  for (const month of ordered) {
    if (expected !== null && month.monthFrom.slice(0, 7) !== expected.slice(0, 7)) break
    // why(invariant): an active export that has run for an earlier month but has no run for this one has not delivered this month yet, so delivery stops before it.
    if ([...firstMonth].some(([f, first]) => first <= month.monthFrom && !month.byExport.has(f))) break
    const figures = [...month.byExport.values()]
    let d: string | null = figures.length === 0 || figures.includes(null) ? null : (figures as string[]).reduce((lo, x) => (x < lo ? x : lo))
    const hold = holds.get(month.monthFrom)
    if (d !== null && hold !== undefined) {
      const cap = dayBefore(hold)
      if (cap < d) d = cap >= month.monthFrom ? cap : null
    }
    if (d === null) break
    through = d
    if (d < month.monthTo) break
    expected = nextMonthStart(month.monthFrom)
  }
  return { through, stopped }
}

export function deliveredThrough(runs: ReadonlyArray<DeliveryRun>, holds: ReadonlyMap<string, string> = new Map()): string | null {
  return deliveryOf(runs, holds).through
}

export interface ManifestInfo {
  runId: string | null
  submittedTime: string | null
  endDate: string | null
  blobNames: string[]
  fileFormat: string | null
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)

function dayOf(v: unknown): string | null {
  const s = str(v)
  if (!s) return null
  const d = s.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && isRealUtcDay(d) ? d : null
}

export function parseManifest(text: string): ManifestInfo | null {
  let j: unknown
  try {
    j = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    // absent-ok: a manifest that is not JSON is passed over, and the next older run's manifest is tried
    return null
  }
  if (typeof j !== 'object' || j === null) return null
  const o = j as Record<string, unknown>
  const info = (o.runInfo && typeof o.runInfo === 'object' ? o.runInfo : {}) as Record<string, unknown>
  const delivery = (o.deliveryConfig && typeof o.deliveryConfig === 'object' ? o.deliveryConfig : {}) as Record<string, unknown>
  const submitted = str(info.submittedTime) ?? str(info.startTime)
  const submittedMs = submitted ? Date.parse(submitted) : NaN
  const blobs = Array.isArray(o.blobs) ? o.blobs : []
  return {
    runId: str(info.runId),
    submittedTime: Number.isFinite(submittedMs) ? new Date(submittedMs).toISOString() : null,
    endDate: dayOf(info.endDate),
    blobNames: blobs.map((b) => str((b as Record<string, unknown> | null)?.blobName)).filter((n): n is string => n !== null),
    fileFormat: str(delivery.fileFormat),
  }
}

const lm = (b: BlobEntry) => {
  const t = b.lastModified ? Date.parse(b.lastModified) : NaN
  return Number.isFinite(t) ? t : 0
}

const isPart = (name: string) => !/(^|\/)manifest\.json$/i.test(name) && /\.(csv|csv\.gz|parquet|gz|snappy\.parquet)$/i.test(name)

export async function discoverRuns(reader: BlobReader, path: string): Promise<ExportOutcome<ExportRun[]>> {
  const out = await discoverRunsWithNotes(reader, path)
  return out.kind === 'ok' ? { kind: 'ok', value: out.value.runs } : out
}

export interface DiscoveredRuns {
  runs: ExportRun[]
  notes: string[]
}

export function exportLabel(exportFolder: string, path: string): string {
  const root = path === '' ? '' : `${path}/`
  const rel = exportFolder.startsWith(root) ? exportFolder.slice(root.length) : exportFolder
  const name = rel.replace(/\/+$/, '')
  return name === '' ? '(the export directory)' : name
}

export async function discoverRunsWithNotes(reader: BlobReader, path: string): Promise<ExportOutcome<DiscoveredRuns>> {
  const root = path === '' ? '' : `${path}/`
  const listed = await reader.list(root)
  if (listed.kind !== 'ok') return listed
  const names = new Set(listed.value.blobs.map((b) => b.name))
  const groups = new Map<string, { exportFolder: string; month: { from: string; to: string }; manifests: BlobEntry[] }>()
  for (const b of listed.value.blobs) {
    if (!/(^|\/)manifest\.json$/i.test(b.name)) continue
    const segments = b.name.slice(root.length).split('/')
    const at = segments.findIndex((s) => parseMonthFolder(s) !== null)
    if (at < 0) continue
    const month = parseMonthFolder(segments[at]!)!
    const exportFolder = root + segments.slice(0, at).map((s) => `${s}/`).join('')
    const key = `${exportFolder}\u0000${month.from}`
    const g = groups.get(key) ?? { exportFolder, month, manifests: [] }
    g.manifests.push(b)
    groups.set(key, g)
  }
  const runs: ExportRun[] = []
  const notes: string[] = []
  for (const { exportFolder, month, manifests: found } of groups.values()) {
    const manifests = found.sort((a, b) => lm(b) - lm(a) || b.name.localeCompare(a.name))
    const passedOver: string[] = []
    let used: string | null = null
    for (const m of manifests) {
      const text = await reader.getText(m.name, MANIFEST_MAX_BYTES)
      if (text.kind !== 'ok') return text
      const info = parseManifest(text.value)
      if (!info) continue
      const runDir = m.name.slice(0, m.name.lastIndexOf('/') + 1)
      const runId = info.runId ?? (runDir.replace(/\/+$/, '').split('/').pop() || m.name)
      const declared = info.blobNames.filter(isPart)
      const resolve = (n: string) => (names.has(n) ? n : names.has(runDir + n.split('/').pop()!) ? runDir + n.split('/').pop()! : null)
      const resolved = declared.map(resolve).filter((n): n is string => n !== null)
      // why(invariant): a run is usable only when every part its manifest declares is there; a run still being written, or one with a lost file, would read as a smaller month and delete cost that was already stored.
      if (resolved.length < declared.length) {
        passedOver.push(`${runId} (${declared.length - resolved.length} of ${declared.length} files not there)`)
        continue
      }
      const partNames = resolved.length > 0 ? resolved : [...names].filter((n) => n.startsWith(runDir) && isPart(n)).sort()
      runs.push({
        monthFrom: month.from,
        monthTo: month.to,
        exportFolder,
        runDir,
        runId,
        runAt: info.submittedTime ?? (m.lastModified && Number.isFinite(Date.parse(m.lastModified)) ? new Date(Date.parse(m.lastModified)).toISOString() : null),
        windowEnd: info.endDate,
        partNames,
        fileFormat: info.fileFormat,
      })
      used = runId
      break
    }
    if (passedOver.length > 0) {
      const who = `Export ${exportLabel(exportFolder, path)}, month ${month.from.slice(0, 7)}`
      notes.push(
        `${who}: run ${passedOver.join(', ')} is not complete, so it was ignored; ${used !== null ? `the previous complete run ${used} is used` : 'no earlier complete run exists, so this export has nothing for that month yet'}.`,
      )
    }
  }
  runs.sort((a, b) => a.monthFrom.localeCompare(b.monthFrom) || a.exportFolder.localeCompare(b.exportFolder))
  return { kind: 'ok', value: { runs, notes } }
}

export interface ColumnIndex {
  date: number
  tags: number
  resource: number
  usd: number
  billing: number
  currency: number
}

const ALIASES = {
  date: ['date', 'usagedate'],
  usd: ['costinusd'],
  billing: ['costinbillingcurrency', 'cost'],
  currency: ['billingcurrency', 'billingcurrencycode', 'currency'],
  resource: ['resourceid', 'instanceid'],
  tags: ['tags'],
} as const

export function resolveColumns(header: string[]): { ok: true; index: ColumnIndex } | { ok: false; missing: string[] } {
  const lower = header.map((h) => h.trim().toLowerCase())
  const find = (names: readonly string[]) => {
    for (const n of names) {
      const i = lower.indexOf(n)
      if (i >= 0) return i
    }
    return -1
  }
  const index: ColumnIndex = {
    date: find(ALIASES.date),
    tags: find(ALIASES.tags),
    resource: find(ALIASES.resource),
    usd: find(ALIASES.usd),
    billing: find(ALIASES.billing),
    currency: find(ALIASES.currency),
  }
  const missing: string[] = []
  if (index.date < 0) missing.push('Date')
  if (index.tags < 0) missing.push('Tags')
  if (index.resource < 0) missing.push('ResourceId')
  if (index.usd < 0 && index.billing < 0) missing.push('CostInUsd or CostInBillingCurrency')
  return missing.length > 0 ? { ok: false, missing } : { ok: true, index }
}

const ISO_STAMP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i

// why(provider): a timestamp that carries Z or an offset is an instant, and the provider bills by UTC day, so it becomes its UTC day; a plain date, or a time with no offset, is already the provider's day and stays as written.
export function parseExportDate(raw: string): string | null {
  const s = raw.trim()
  const stamp = ISO_STAMP.exec(s)
  if (stamp) {
    if (!isRealUtcDay(stamp[1]!)) return null
    let off = stamp[3]!.toUpperCase()
    if (off !== 'Z') {
      const digits = off.slice(1).replace(':', '')
      off = `${off[0]}${digits.slice(0, 2)}:${digits.slice(2).padEnd(2, '0')}`
    }
    const ms = Date.parse(`${stamp[1]}T${stamp[2]}${off}`)
    return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(s)
  if (iso) {
    const d = `${iso[1]}-${iso[2]}-${iso[3]}`
    return isRealUtcDay(d) ? d : null
  }
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|[T ])/.exec(s)
  if (us) {
    const d = `${us[3]}-${us[1]!.padStart(2, '0')}-${us[2]!.padStart(2, '0')}`
    return isRealUtcDay(d) ? d : null
  }
  return null
}

// why(provider): exports write tags as a JSON object, or as the same pairs without the outer braces, depending on the agreement type.
export function parseTags(raw: string): Record<string, string> | null {
  const s = raw.trim()
  if (s === '') return {}
  let text = s
  if (!text.startsWith('{')) text = `{${text}}`
  try {
    const j: unknown = JSON.parse(text)
    if (typeof j !== 'object' || j === null || Array.isArray(j)) return null
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(j)) out[k] = typeof v === 'string' ? v : v === null ? '' : String(v)
    return out
  } catch {
    // absent-ok: unparseable tags are counted as a malformed row by the caller, not dropped
    return null
  }
}

export function agentNameOf(tags: Record<string, string>): string | null {
  for (const [k, v] of Object.entries(tags)) {
    if (k.trim().toLowerCase() === 'agent.name') return v.trim() === '' ? null : v
  }
  return null
}

const ACCOUNT_SEGMENT = /^(.*?\/providers\/microsoft\.cognitiveservices\/accounts\/[^/]+)/i

export function foundryResourceOf(resourceId: string): string {
  const id = resourceId.trim().toLowerCase()
  const m = ACCOUNT_SEGMENT.exec(id)
  return m ? m[1]! : id
}

// why(provider): charges are summed at the precision the export gives (a scaled integer), and rounded once per stored day, so many small rows do not drift the way summed floats do.
const SCALE_DIGITS = 18
const TO_MICRO = 10n ** BigInt(SCALE_DIGITS - 6)

type Amount = { kind: 'none' } | { kind: 'bad' } | { kind: 'ok'; value: bigint }

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i

export function toScaled(raw: string | undefined): Amount {
  const s = (raw ?? '').trim()
  if (s === '') return { kind: 'none' }
  const m = DECIMAL.exec(s)
  if (!m) return { kind: 'bad' }
  const whole = m[2] ?? ''
  const frac = m[3] ?? ''
  if (whole === '' && frac === '') return { kind: 'bad' }
  const exp = m[4] ? Number(m[4]) : 0
  if (!Number.isInteger(exp) || Math.abs(exp) > 30) return { kind: 'bad' }
  const shift = SCALE_DIGITS + exp - frac.length
  let v = BigInt(whole + frac)
  if (shift >= 0) v *= 10n ** BigInt(shift)
  else {
    const div = 10n ** BigInt(-shift)
    const q = v / div
    v = (v % div) * 2n >= div ? q + 1n : q
  }
  return { kind: 'ok', value: m[1] === '-' ? -v : v }
}

export function formatMicro(v: bigint): string {
  const neg = v < 0n
  const a = neg ? -v : v
  let q = a / TO_MICRO
  if ((a % TO_MICRO) * 2n >= TO_MICRO) q += 1n
  const whole = q / 1_000_000n
  const frac = (q % 1_000_000n).toString().padStart(6, '0')
  return `${neg && q !== 0n ? '-' : ''}${whole}.${frac}`
}

export type CostRow =
  | { kind: 'skip' }
  | { kind: 'malformed'; day: string | null }
  | { kind: 'agent'; day: string; foundryResource: string; name: string; usd: bigint | null; billing: bigint; currency: string }

export function readCostRow(ix: ColumnIndex, cells: string[], month: { from: string; to: string }): CostRow {
  const rawTags = cells[ix.tags] ?? ''
  if (rawTags.trim() === '') return { kind: 'skip' }
  const parsedDay = parseExportDate(cells[ix.date] ?? '')
  const dayHint = parsedDay !== null && parsedDay >= month.from && parsedDay <= month.to ? parsedDay : null
  const tags = parseTags(rawTags)
  if (tags === null) return /agent\.name/i.test(rawTags) ? { kind: 'malformed', day: dayHint } : { kind: 'skip' }
  const name = agentNameOf(tags)
  if (name === null) return { kind: 'skip' }
  const resource = (cells[ix.resource] ?? '').trim()
  if (dayHint === null || resource === '') return { kind: 'malformed', day: dayHint }
  const usd = ix.usd >= 0 ? toScaled(cells[ix.usd]) : ({ kind: 'none' } as const)
  const billing = ix.billing >= 0 ? toScaled(cells[ix.billing]) : ({ kind: 'none' } as const)
  if (usd.kind === 'bad' || billing.kind === 'bad') return { kind: 'malformed', day: dayHint }
  if (usd.kind === 'none' && billing.kind === 'none') return { kind: 'malformed', day: dayHint }
  const currencyCell = ix.currency >= 0 ? (cells[ix.currency] ?? '').trim().toUpperCase() : ''
  // why(provider): the dollar figure comes from the USD column; billing cost counts as dollars only when the billing currency is USD, and is never converted. A row with a USD figure and no billing amount is kept with the USD figure as its billing amount in USD, whatever the currency column says.
  let currency: string
  let billingValue: bigint
  if (billing.kind === 'ok') {
    billingValue = billing.value
    currency = currencyCell !== '' ? currencyCell : ix.billing < 0 ? 'USD' : 'unknown'
  } else {
    billingValue = (usd as { value: bigint }).value
    currency = 'USD'
  }
  let usdValue: bigint | null = null
  if (usd.kind === 'ok') usdValue = usd.value
  else if (billing.kind === 'ok' && currency === 'USD') usdValue = billing.value
  return { kind: 'agent', day: dayHint, foundryResource: foundryResourceOf(resource), name, usd: usdValue, billing: billingValue, currency }
}

interface DayAcc {
  day: string
  foundryResource: string
  name: string
  usd: bigint
  usdMissing: boolean
  billing: bigint
  currencies: Set<string>
}

const concat = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts))

async function* textChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const iter = (body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  // why(provider): the gzip magic is two bytes and a network chunk can be one, so read until two bytes are in hand (or the body ends) before choosing gzip or plain.
  const head: Uint8Array[] = []
  let have = 0
  let ended = false
  while (have < 2) {
    const n = await iter.next()
    if (n.done) {
      ended = true
      break
    }
    head.push(n.value)
    have += n.value.length
  }
  if (have === 0) return
  const first = concat(head)
  const gz = first.length >= 2 && first[0] === 0x1f && first[1] === 0x8b
  async function* all(): AsyncGenerator<Uint8Array> {
    yield first
    if (ended) return
    for (;;) {
      const n = await iter.next()
      if (n.done) return
      yield n.value
    }
  }
  const decoder = new TextDecoder('utf-8')
  let source: AsyncIterable<Uint8Array> = all()
  if (gz) {
    const src = Readable.from(all())
    const gunzip = createGunzip()
    src.on('error', (e) => gunzip.destroy(e))
    src.pipe(gunzip)
    source = gunzip
  }
  for await (const c of source) {
    const text = decoder.decode(c, { stream: true })
    if (text !== '') yield text
  }
  const tail = decoder.decode()
  if (tail !== '') yield tail
}

export type AggregateOutcome<T> = ExportOutcome<T> | { kind: 'deadline' }

export interface AggregateOptions {
  stop?: () => boolean
}

export async function aggregateRun(reader: BlobReader, run: ExportRun, opts: AggregateOptions = {}): Promise<AggregateOutcome<RunAggregate>> {
  if ((run.fileFormat && /parquet/i.test(run.fileFormat)) || run.partNames.some((n) => /\.parquet$/i.test(n))) {
    return { kind: 'schema', detail: 'export format must be CSV' }
  }
  const month = { from: run.monthFrom, to: run.monthTo }
  const acc = new Map<string, DayAcc>()
  let rowsRead = 0
  let rowsTagged = 0
  let malformedRows = 0
  let firstMalformedDay: string | null = null
  for (const part of run.partNames) {
    const got = await reader.get(part)
    if (got.kind !== 'ok') return got
    let index: ColumnIndex | null = null
    try {
      for await (const cells of csvRows(textChunks(got.value.body))) {
        if (opts.stop?.()) {
          await got.value.body.cancel().catch(() => undefined)
          return { kind: 'deadline' }
        }
        if (index === null) {
          const cols = resolveColumns(cells)
          if (!cols.ok) return { kind: 'schema', detail: `${part.split('/').pop()} has no ${cols.missing.join(', ')} column` }
          index = cols.index
          continue
        }
        rowsRead++
        const r = readCostRow(index, cells, month)
        if (r.kind === 'skip') continue
        if (r.kind === 'malformed') {
          malformedRows++
          // why(invariant): a tagged row that cannot be read may belong to any day, so delivery is held before its day, or before the month when its day is unreadable.
          const at = r.day ?? run.monthFrom
          if (firstMalformedDay === null || at < firstMalformedDay) firstMalformedDay = at
          continue
        }
        rowsTagged++
        const key = `${r.day}\u0000${r.foundryResource}\u0000${r.name}`
        let a = acc.get(key)
        if (!a) {
          a = { day: r.day, foundryResource: r.foundryResource, name: r.name, usd: 0n, usdMissing: false, billing: 0n, currencies: new Set() }
          acc.set(key, a)
        }
        if (r.usd === null) a.usdMissing = true
        else a.usd += r.usd
        a.billing += r.billing
        a.currencies.add(r.currency)
      }
    } catch (e) {
      await got.value.body.cancel().catch(() => undefined)
      return { kind: 'failed', status: null, detail: `could not read ${part.split('/').pop()}: ${e instanceof Error ? e.message : String(e)}` }
    }
  }
  const rows: AgentDay[] = [...acc.values()]
    .map((a) => ({
      day: a.day,
      foundryResource: a.foundryResource,
      name: a.name,
      costUsd: a.usdMissing ? null : formatMicro(a.usd),
      costBilling: formatMicro(a.billing),
      billingCurrency: a.currencies.size === 1 ? [...a.currencies][0]! : 'MIXED',
    }))
    .sort((x, y) => x.day.localeCompare(y.day) || x.foundryResource.localeCompare(y.foundryResource) || x.name.localeCompare(y.name))
  return { kind: 'ok', value: { rows, rowsRead, rowsTagged, malformedRows, firstMalformedDay } }
}

export interface MonthRuns {
  monthFrom: string
  monthTo: string
  runs: ExportRun[]
}

export function groupMonths(runs: ExportRun[]): MonthRuns[] {
  const by = new Map<string, MonthRuns>()
  for (const r of runs) {
    const m = by.get(r.monthFrom) ?? { monthFrom: r.monthFrom, monthTo: r.monthTo, runs: [] }
    m.runs.push(r)
    by.set(r.monthFrom, m)
  }
  return [...by.values()].sort((a, b) => a.monthFrom.localeCompare(b.monthFrom))
}

// why(invariant): one run id for one export keeps the stored id as before; several exports give the sorted ids joined, so any export's new run changes it.
export function monthRunId(month: MonthRuns): string {
  return month.runs.map((r) => r.runId).sort().join('+')
}

export interface MonthAggregate extends RunAggregate {
  duplicateScopeRows: number
}

const runTime = (r: Pick<ExportRun, 'runAt'>) => {
  const t = r.runAt ? Date.parse(r.runAt) : NaN
  return Number.isFinite(t) ? t : -Infinity
}

export async function aggregateMonth(reader: BlobReader, month: MonthRuns, opts: AggregateOptions = {}): Promise<AggregateOutcome<MonthAggregate>> {
  const merged = new Map<string, AgentDay>()
  const out: MonthAggregate = { rows: [], rowsRead: 0, rowsTagged: 0, malformedRows: 0, firstMalformedDay: null, duplicateScopeRows: 0 }
  // why(invariant): when two exports carry the same day, resource and agent, the export that ran last holds the newer figure, so it wins whatever order the folders sort in.
  const newestFirst = [...month.runs].sort((a, b) => runTime(b) - runTime(a) || a.exportFolder.localeCompare(b.exportFolder))
  for (const run of newestFirst) {
    const agg = await aggregateRun(reader, run, opts)
    if (agg.kind !== 'ok') return agg
    out.rowsRead += agg.value.rowsRead
    out.rowsTagged += agg.value.rowsTagged
    out.malformedRows += agg.value.malformedRows
    const fm = agg.value.firstMalformedDay
    if (fm !== null && (out.firstMalformedDay === null || fm < out.firstMalformedDay)) out.firstMalformedDay = fm
    for (const row of agg.value.rows) {
      const key = `${row.day}\u0000${row.foundryResource}\u0000${row.name}`
      // why(invariant): the same day, resource and agent from two exports means the exports overlap a scope, so the charge is taken once.
      if (merged.has(key)) out.duplicateScopeRows++
      else merged.set(key, row)
    }
  }
  out.rows = [...merged.values()].sort((x, y) => x.day.localeCompare(y.day) || x.foundryResource.localeCompare(y.foundryResource) || x.name.localeCompare(y.name))
  return { kind: 'ok', value: out }
}
