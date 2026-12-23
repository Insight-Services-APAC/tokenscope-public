import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import * as schema from '../../../drizzle/schema'
import { createDbClient, RUNTIME_SESSION_PARAMETERS } from '../../../drizzle/connect'
import { routeEvent } from '../helpers/route-event'
import type { VolumeFixture } from '../helpers/volume'
import type { GateRoute } from '../../volume/routes'
import { resetReportCache } from '../../../server/reporting/report-cache'

export interface CapturedStatement {
  text: string
  params: unknown[]
  sentAt?: number
}

export interface CapturingDb {
  db: PostgresJsDatabase<typeof schema>
  client: ReturnType<typeof createDbClient>
  drain(): CapturedStatement[]
  end(): Promise<void>
}

export function createCapturingDb(url: string, connection: Record<string, string | number> = {}): CapturingDb {
  let sink: CapturedStatement[] = []
  const client = createDbClient(url, {
    max: 10,
    idle_timeout: 120,
    connect_timeout: 10,
    connection: { TimeZone: 'UTC', ...RUNTIME_SESSION_PARAMETERS, ...connection },
  })
  const db = drizzle(client, {
    schema,
    logger: {
      logQuery(text: string, params: unknown[]) {
        sink.push({ text, params, sentAt: performance.now() })
      },
    },
  })
  return {
    db,
    client,
    drain() {
      const out = sink
      sink = []
      return out
    },
    end: () => client.end({ timeout: 5 }),
  }
}

export const PEOPLE_SCALE_TABLES = [
  'usage_rollup_daily',
  'provider_usage_fact',
  'unaccounted_usage',
  'attribution_record',
  'm365_person_day',
  'm365_session',
  'm365_detail_fetch',
] as const

const WATCHED_TABLES = ['actual_spend', 'reconciliation_record', 'unaccounted_usage_model', 'teammate'] as const

interface SortGroups {
  'Sort Methods Used'?: string[]
  'Sort Space Memory'?: { 'Peak Sort Space Used'?: number }
  'Sort Space Disk'?: { 'Peak Sort Space Used'?: number }
}

function groupSort(label: string, g: SortGroups | undefined): string {
  if (!g) return ''
  return (
    ` ${label}=${(g['Sort Methods Used'] ?? []).join('+')}` +
    ` mem=${g['Sort Space Memory']?.['Peak Sort Space Used'] ?? 0}kB` +
    ` disk=${g['Sort Space Disk']?.['Peak Sort Space Used'] ?? 0}kB`
  )
}

export interface PlanNode {
  'Node Type': string
  'Relation Name'?: string
  'Index Name'?: string
  'Plan Rows'?: number
  'Parent Relationship'?: string
  'Actual Total Time'?: number
  'Actual Loops'?: number
  'Actual Rows'?: number
  'Index Cond'?: string
  'Recheck Cond'?: string
  Filter?: string
  'Rows Removed by Filter'?: number
  'Parallel Aware'?: boolean
  'Sort Method'?: string
  'Sort Space Used'?: number
  'Sort Space Type'?: string
  'Sort Key'?: string[]
  'HashAgg Batches'?: number
  'Disk Usage'?: number
  'Full-sort Groups'?: SortGroups
  'Pre-sorted Groups'?: SortGroups
  Plans?: PlanNode[]
}

export function parentTable(relation: string): string {
  return relation.replace(/_(\d{4}_\d{2}|default)$/, '')
}

export interface PlanFacts {
  seqScans: string[]
  watchedSeqScans: string[]
  indexes: string[]
  rows: number
  seqScanReads: Array<{ table: string; read: number | null }>
}

export const LARGE_RELATION_ROWS = 10_000

export type RelationSizes = ReadonlyMap<string, number>

export async function loadRelationSizes(client: CapturingDb['client']): Promise<RelationSizes> {
  const rows = await client<{ relname: string; reltuples: number }[]>`
    SELECT c.relname, c.reltuples::float8 AS reltuples
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'`
  return new Map(rows.map((row) => [row.relname, Number(row.reltuples)]))
}

export function planFacts(root: PlanNode, sizes: RelationSizes): PlanFacts {
  const seq = new Set<string>()
  const watched = new Set<string>()
  const indexes = new Set<string>()
  const seqScanReads: PlanFacts['seqScanReads'] = []
  const walk = (n: PlanNode, read: number | null): void => {
    if (
      n['Node Type'] === 'Seq Scan' &&
      n['Relation Name'] &&
      (sizes.get(n['Relation Name']) ?? 0) >= LARGE_RELATION_ROWS
    ) {
      const table = parentTable(n['Relation Name'])
      const people = (PEOPLE_SCALE_TABLES as readonly string[]).includes(table)
      if (people) seq.add(table)
      else if ((WATCHED_TABLES as readonly string[]).includes(table)) watched.add(table)
      if (people) seqScanReads.push({ table, read })
    }
    if (n['Index Name']) indexes.add(n['Index Name'])
    for (const child of n.Plans ?? []) walk(child, read)
  }
  const subs = batchedReadPlans(root)
  if (subs) {
    subs.forEach((agg, i) => walk(agg, i))
    for (const other of root.Plans ?? []) if (!subs.includes(other)) walk(other, null)
  } else walk(root, null)
  return {
    seqScans: [...seq].sort(),
    watchedSeqScans: [...watched].sort(),
    indexes: [...indexes].sort(),
    rows: readRows(root),
    seqScanReads,
  }
}

function batchedReadPlans(root: PlanNode): PlanNode[] | null {
  const subs = (root.Plans ?? []).filter((p) => p['Parent Relationship'] === 'InitPlan' || p['Parent Relationship'] === 'SubPlan')
  return root['Node Type'] === 'Result' && subs.length > 0 ? subs : null
}

function readRows(root: PlanNode): number {
  const subs = batchedReadPlans(root)
  if (!subs) return root['Plan Rows'] ?? 0
  return Math.max(...subs.map((agg) => Math.max(0, ...(agg.Plans ?? []).map((p) => p['Plan Rows'] ?? 0))))
}

const BATCHED_READ = /jsonb_agg\(to_jsonb\(q\)\)/g

export function readsIn(text: string): number {
  return Math.max(1, (text.match(BATCHED_READ) ?? []).length)
}

export function readText(text: string, i: number | null, chars = 240): string {
  const flat = text.replace(/\s+/g, ' ')
  if (i === null) return flat.slice(0, chars)
  const at = [...flat.matchAll(BATCHED_READ)][i]?.index
  if (at === undefined) return flat.slice(0, chars)
  const from = flat.indexOf('FROM (', at)
  const start = from === -1 ? at : from + 'FROM ('.length
  return flat.slice(start, start + chars).trim()
}

const IS_CONTEXT = /set_config\('(app\.user_region_id|work_mem)'/
// why(invariant): later reads name My usage's live copy, so each replay makes it first; unlike the settings it is real work and counts as a statement.
const IS_LIVE_COPY = /^\s*DO \$ts_me_live\$/
// why(invariant): a read whose text opens with a comment is still a read; matching only the first keyword hid such reads from EXPLAIN.
// why(invariant): PostgreSQL block comments nest, so a block ends only when its depth returns to zero; an unclosed one leaves no statement.
function skipLeadingComments(text: string): string {
  let i = 0
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++
    if (text.startsWith('--', i)) {
      const nl = text.slice(i).search(/[\r\n]/)
      if (nl === -1) return ''
      i += nl + 1
    } else if (text.startsWith('/*', i)) {
      let depth = 0
      do {
        if (text.startsWith('/*', i)) { depth++; i += 2 }
        else if (text.startsWith('*/', i)) { depth--; i += 2 }
        else i++
      } while (depth > 0 && i < text.length)
      if (depth > 0) return ''
    } else {
      return text.slice(i)
    }
  }
}
export function isRead(text: string): boolean {
  return /^(select|with)\b/i.test(skipLeadingComments(text))
}

export function liveCopySelect(text: string): string | null {
  return /\bAS\s+(SELECT[\s\S]*?);\s*EXCEPTION\b/i.exec(text)?.[1] ?? null
}

async function explain(
  client: CapturingDb['client'],
  context: CapturedStatement[],
  stmt: CapturedStatement,
  sizes: RelationSizes,
  analyze = false,
): Promise<PlanFacts & { times: Array<{ read: number | null; ms: number; nodes: string[] }>; planningMs: number; executionMs: number }> {
  const rows = await client.begin(async (trx) => {
    // why(invariant): the context first, as the request ran it (My usage's live copy is a temp table, which a read-only transaction cannot create), then read only: a transaction may turn read-only after its first query, never back.
    for (const c of context) await trx.unsafe(c.text, c.params as never[])
    if (analyze) await trx.unsafe('SET TRANSACTION READ ONLY')
    return trx.unsafe(`EXPLAIN (${analyze ? 'ANALYZE, ' : ''}FORMAT JSON) ${stmt.text}`, stmt.params as never[])
  })
  const plan = (rows[0] as Record<string, unknown>)['QUERY PLAN'] as {
    Plan: PlanNode
    'Execution Time'?: number
    'Planning Time'?: number
    JIT?: { Functions?: number; Timing?: { Total?: number } }
  }[]
  const root = plan[0]!.Plan
  if (!analyze) return { ...planFacts(root, sizes), times: [], planningMs: 0, executionMs: 0 }
  const jit = plan[0]!.JIT
  const outside =
    `outside the nodes: planning=${Math.round(plan[0]!['Planning Time'] ?? 0)}ms ` +
    `jit=${Math.round(jit?.Timing?.Total ?? 0)}ms (${jit?.Functions ?? 0} functions)`
  return {
    ...planFacts(root, sizes),
    times: readTimes(root, plan[0]!['Execution Time'] ?? 0).map((t) => ({ ...t, nodes: [outside, ...t.nodes] })),
    planningMs: plan[0]!['Planning Time'] ?? 0,
    executionMs: plan[0]!['Execution Time'] ?? 0,
  }
}

function readTimes(root: PlanNode, executionMs: number): Array<{ read: number | null; ms: number; nodes: string[] }> {
  const subs = batchedReadPlans(root)
  if (!subs) return [{ read: null, ms: executionMs, nodes: busiestNodes(root) }]
  return subs.map((agg, i) => ({
    read: i,
    ms: (agg['Actual Total Time'] ?? 0) * (agg['Actual Loops'] ?? 1),
    nodes: busiestNodes(agg),
  }))
}

function busiestNodes(root: PlanNode, top = 4): string[] {
  const all: Array<{ self: number; label: string }> = []
  const total = (n: PlanNode) => (n['Actual Total Time'] ?? 0) * (n['Actual Loops'] ?? 1)
  const walk = (n: PlanNode): void => {
    const kids = n.Plans ?? []
    const self = Math.max(0, total(n) - kids.reduce((a, k) => a + total(k), 0))
    const on = n['Index Name'] ? ` ${n['Relation Name'] ?? ''} using ${n['Index Name']}` : n['Relation Name'] ? ` ${n['Relation Name']}` : ''
    const why = [
      n['Index Cond'] ? ` cond=${n['Index Cond'].slice(0, 160)}` : '',
      n['Recheck Cond'] ? ` recheck=${n['Recheck Cond'].slice(0, 160)}` : '',
      n.Filter ? ` filter=${n.Filter.slice(0, 200)}` : '',
      n['Rows Removed by Filter'] !== undefined ? ` removed=${n['Rows Removed by Filter']}` : '',
      n['Sort Method'] ? ` sort=${n['Sort Method']}/${n['Sort Space Type'] ?? '?'}:${n['Sort Space Used'] ?? '?'}kB` : '',
      groupSort('full', n['Full-sort Groups']),
      groupSort('presorted', n['Pre-sorted Groups']),
      n['Sort Key'] ? ` key=${n['Sort Key'].join(',').slice(0, 160)}` : '',
      n['HashAgg Batches'] !== undefined ? ` hashBatches=${n['HashAgg Batches']} disk=${n['Disk Usage'] ?? 0}kB` : '',
    ].join('')
    all.push({
      self,
      label:
        `${n['Parallel Aware'] ? 'Parallel ' : ''}${n['Node Type']}${on} est=${n['Plan Rows'] ?? '?'} ` +
        `rows=${n['Actual Rows'] ?? '?'} loops=${n['Actual Loops'] ?? '?'} self=${Math.round(self)}ms${why}`,
    })
    for (const k of kids) walk(k)
  }
  walk(root)
  return all.sort((a, b) => b.self - a.self).slice(0, top).map((n) => n.label)
}

const SLOW_ROUTE_MS = 4000

export function listLength(body: unknown, key: string): number {
  const list = (body as Record<string, unknown> | null | undefined)?.[key]
  if (!Array.isArray(list)) throw new Error(`the answer has no list called ${key}`)
  return list.length
}

export function largestList(body: unknown): number {
  if (typeof body === 'string') {
    const lines = body.split('\n').filter((l) => l.trim().length > 0).length
    return Math.max(0, lines - 1)
  }
  let max = 0
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      if (v.length > max) max = v.length
      for (const item of v) walk(item)
    } else if (v !== null && typeof v === 'object') {
      for (const item of Object.values(v as Record<string, unknown>)) walk(item)
    }
  }
  walk(body)
  return max
}

export interface RouteResult {
  id: string
  page: string
  error: string | null
  ms: number
  statements: number
  reads: number
  seqScans: string[]
  watchedSeqScans: string[]
  seqScanAt: string[]
  maxPlanRows: number
  largestList: number
  bytes: number
  planErrors: string[]
  slowestReads: string[]
  slowestPlan: string[]
  budget?: RouteBudget
  firstMs?: number
}

// why(perf): summed over the statements whose EXPLAIN ANALYZE replay succeeded, after the request; a replay's own overhead and warm cache mean it sizes the database's share, not a split of the route's wall time
export interface RouteBudget {
  explained: number
  planningMs: number
  executionMs: number
}

function addToBudget(result: RouteResult, facts: { planningMs: number; executionMs: number }): void {
  const b = (result.budget ??= { explained: 0, planningMs: 0, executionMs: 0 })
  b.explained += 1
  b.planningMs = Math.round((b.planningMs + facts.planningMs) * 10) / 10
  b.executionMs = Math.round((b.executionMs + facts.executionMs) * 10) / 10
}

const deferred = new WeakMap<RouteResult, CapturedStatement[]>()

const wantsAnalysis = (route: GateRoute, ms: number): boolean =>
  route.explainReads === true || ms >= SLOW_ROUTE_MS || (route.timeCeilingMs != null && ms > route.timeCeilingMs)

export async function runGateRoute(
  capture: CapturingDb,
  route: GateRoute,
  fx: VolumeFixture,
  sizes: RelationSizes,
  deferAnalysis = false,
): Promise<RouteResult> {
  const result: RouteResult = {
    id: route.id,
    page: route.page,
    error: null,
    ms: 0,
    statements: 0,
    reads: 0,
    seqScans: [],
    watchedSeqScans: [],
    seqScanAt: [],
    maxPlanRows: 0,
    largestList: 0,
    bytes: 0,
    planErrors: [],
    slowestReads: [],
    slowestPlan: [],
  }
  let body: unknown
  capture.drain()
  const t0 = performance.now()
  const envBefore = Object.fromEntries(Object.keys(route.env ?? {}).map((k) => [k, process.env[k]]))
  Object.assign(process.env, route.env ?? {})
  try {
    const mod = await route.load()
    const req = route.request(fx)
    const event = routeEvent({ method: req.method ?? 'GET', session: req.session, query: req.query, params: req.params, body: req.body })
    body = await mod.default(event as never)
  } catch (err) {
    const e = err as { statusCode?: number; statusMessage?: string; message?: string }
    result.error = `${e.statusCode ?? ''} ${e.statusMessage ?? e.message ?? String(err)}`.trim()
  } finally {
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
  }
  result.ms = Math.round(performance.now() - t0)
  const sent = capture.drain()
  result.largestList = typeof route.peopleList === 'string' ? listLength(body, route.peopleList) : largestList(body)
  result.bytes = Buffer.byteLength(typeof body === 'string' ? body : (JSON.stringify(body) ?? ''), 'utf8')

  const seq = new Set<string>()
  const watched = new Set<string>()
  const analyze = !deferAnalysis && wantsAnalysis(route, result.ms)
  if (deferAnalysis) deferred.set(result, sent)
  const timed: TimedRead[] = []
  const context: CapturedStatement[] = []
  for (const sentStmt of sent) {
    let stmt = sentStmt
    if (IS_CONTEXT.test(stmt.text)) {
      context.push(stmt)
      continue
    }
    if (IS_LIVE_COPY.test(stmt.text)) {
      const probe = liveCopySelect(stmt.text)
      result.statements += 1
      if (!probe) {
        result.planErrors.push(`the live copy's SELECT could not be found :: ${stmt.text.replace(/\s+/g, ' ').slice(0, 160)}`)
        context.push(stmt)
        continue
      }
      stmt = { text: probe, params: [] }
      result.reads += readsIn(probe)
    } else {
      result.statements += 1
      result.reads += readsIn(stmt.text)
    }
    if (!isRead(stmt.text)) continue
    try {
      const facts = analyze
        ? await explain(capture.client, context, stmt, sizes, true).catch(() =>
            explain(capture.client, context, stmt, sizes),
          )
        : await explain(capture.client, context, stmt, sizes)
      for (const at of facts.times) timed.push({ ms: at.ms, text: readText(stmt.text, at.read, route.explainReads ? 320 : 160), nodes: at.nodes })
      if (facts.times.length > 0) addToBudget(result, facts)
      for (const t of facts.seqScans) seq.add(t)
      for (const t of facts.watchedSeqScans) watched.add(t)
      for (const at of facts.seqScanReads) result.seqScanAt.push(`${at.table} :: ${readText(stmt.text, at.read)}`)
      if (facts.rows > result.maxPlanRows) result.maxPlanRows = facts.rows
    } catch (err) {
      result.planErrors.push(`${(err as Error).message} :: ${stmt.text.replace(/\s+/g, ' ').slice(0, 160)}`)
    }
    if (IS_LIVE_COPY.test(sentStmt.text)) context.push(sentStmt)
  }
  capture.drain()
  fillSlowest(result, route, timed)
  result.seqScans = [...seq].sort()
  result.watchedSeqScans = [...watched].sort()
  return result
}

type TimedRead = { ms: number; text: string; nodes: string[] }

function fillSlowest(result: RouteResult, route: GateRoute, timed: TimedRead[]): void {
  const slowest = timed.sort((a, b) => b.ms - a.ms).slice(0, route.explainReads ? 12 : 3)
  result.slowestReads = slowest.map((r) => `${Math.round(r.ms)}ms :: ${r.text}`)
  result.slowestPlan = route.explainReads
    ? slowest.slice(0, 3).flatMap((r, i) => [`read ${i + 1} (${Math.round(r.ms)}ms):`, ...r.nodes])
    : (slowest[0]?.nodes ?? [])
}

export async function analyseDeferred(
  capture: CapturingDb,
  route: GateRoute,
  result: RouteResult,
  sizes: RelationSizes,
  ms: number,
): Promise<void> {
  const sent = deferred.get(result)
  deferred.delete(result)
  if (!sent || !wantsAnalysis(route, ms)) return
  const timed: TimedRead[] = []
  const context: CapturedStatement[] = []
  for (const sentStmt of sent) {
    if (IS_CONTEXT.test(sentStmt.text)) {
      context.push(sentStmt)
      continue
    }
    const probe = IS_LIVE_COPY.test(sentStmt.text) ? liveCopySelect(sentStmt.text) : null
    const stmt = probe ? { text: probe, params: [] } : sentStmt
    if (isRead(stmt.text)) {
      const facts = await explain(capture.client, context, stmt, sizes, true).catch(() => null)
      for (const at of facts?.times ?? []) timed.push({ ms: at.ms, text: readText(stmt.text, at.read, route.explainReads ? 320 : 160), nodes: at.nodes })
      if (facts && facts.times.length > 0) addToBudget(result, facts)
    }
    if (IS_LIVE_COPY.test(sentStmt.text)) context.push(sentStmt)
  }
  capture.drain()
  fillSlowest(result, route, timed)
}

// why(perf): a shared CI runner's wall clock swings by a third between runs, and the statement, read and seq-scan counts already catch extra work, so a route's time cap blocks only past this margin.
export const RUNNER_TIME_MARGIN = 1.5
export const onRunner = (capMs: number): number => Math.round(capMs * RUNNER_TIME_MARGIN)

export function overTargetNote(id: string, ms: number, targetMs: number): string | null {
  if (ms <= targetMs || ms > onRunner(targetMs)) return null
  return `::warning title=Volume gate::${id} took ${ms} ms, over its ${targetMs} ms target but inside the runner margin`
}

export function routeTimeLimitMs(route: GateRoute): number | undefined {
  const limits = [route.timeCeilingMs, route.exportCeiling?.ms].filter((n): n is number => n != null)
  return limits.length ? Math.min(...limits) : undefined
}

export async function runGateRouteTimed(
  capture: CapturingDb,
  route: GateRoute,
  fx: VolumeFixture,
  sizes: RelationSizes,
  run: typeof runGateRoute = runGateRoute,
  clearCache: () => void = resetReportCache,
  analyse: typeof analyseDeferred = analyseDeferred,
): Promise<RouteResult> {
  const limit = routeTimeLimitMs(route)
  if (limit === undefined) return run(capture, route, fx, sizes)
  const first = await run(capture, route, fx, sizes, true)
  let ms = first.ms
  if (first.error === null && first.ms > limit) {
    clearCache()
    const again = await run(capture, route, fx, sizes, true)
    const same = again.error === null && again.statements === first.statements && again.reads === first.reads
    const differs = again.error ?? `${again.statements} statements and ${again.reads} reads, not ${first.statements} and ${first.reads}`
    console.warn(
      `[volume-gate] ${route.id}: ${first.ms} ms, over its ${limit} ms limit; timed again: ${again.ms} ms` +
        (same ? '' : ` (not counted: ${differs})`),
    )
    if (same) ms = again.ms
  }
  await analyse(capture, route, first, sizes, Math.max(first.ms, ms))
  return ms === first.ms ? first : { ...first, ms, firstMs: first.ms }
}

export async function explainText(client: CapturingDb['client'], stmt: CapturedStatement): Promise<string> {
  try {
    const rows = await client.unsafe(`EXPLAIN ${stmt.text}`, stmt.params as never[])
    return rows.map((row) => String((row as Record<string, unknown>)['QUERY PLAN'])).join('\n')
  } catch (err) {
    return `could not explain: ${(err as Error).message}`
  }
}

export async function explainAnalyzedText(
  client: CapturingDb['client'],
  stmt: CapturedStatement,
  timeoutMs = 600_000,
): Promise<string> {
  const rollback = new Error('explain-analyzed: roll back')
  let plan = ''
  try {
    await client.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`)
      const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${stmt.text}`, stmt.params as never[])
      plan = rows.map((row) => String((row as Record<string, unknown>)['QUERY PLAN'])).join('\n')
      throw rollback
    })
  } catch (err) {
    if (err !== rollback) return `could not explain analyze: ${(err as Error).message}`
  }
  return plan
}

// why(perf): statements of one transaction run one after another, so the gap to the next one sent is a statement's share of the run
export function statementGaps(statements: CapturedStatement[], endedAt: number): number[] {
  return statements.map((st, i) => {
    const next = statements[i + 1]?.sentAt ?? endedAt
    return st.sentAt === undefined ? 0 : Math.max(0, Math.round(next - st.sentAt))
  })
}

const NOT_EXPLAINABLE = /^\s*(?:lock|set|savepoint|release|begin|commit|rollback)\b/i

// why(perf): EXPLAIN ANALYZE runs each write, so a rolled-back replay in order sees the state the real run saw
export interface AnalyzedReplay {
  plans: string[]
  error: { statement: number; message: string } | null
}

export async function replayAnalyzed(client: CapturingDb['client'], statements: CapturedStatement[]): Promise<AnalyzedReplay> {
  const rollback = new Error('replay-analyzed: roll back')
  const plans: string[] = []
  try {
    await client.begin(async (tx) => {
      for (const st of statements) {
        if (NOT_EXPLAINABLE.test(st.text)) {
          await tx.unsafe(st.text, st.params as never[])
          plans.push('')
          continue
        }
        const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${st.text}`, st.params as never[])
        plans.push(rows.map((row) => String((row as Record<string, unknown>)['QUERY PLAN'])).join('\n'))
      }
      throw rollback
    })
  } catch (err) {
    if (err !== rollback) return { plans, error: { statement: plans.length + 1, message: (err as Error).message } }
  }
  return { plans, error: null }
}

// why(perf): a fixed CPU sum (streamed through the SELECT list, so it never touches disk) and a fixed on-disk sort, logged beside a timing, tell a slow runner from a slow query
export async function runnerCalibration(client: CapturingDb['client']): Promise<{ cpuMs: number; spillMs: number }> {
  const t0 = performance.now()
  await client.unsafe('SELECT sum(x) FROM (SELECT generate_series(1, 3000000) AS x) s')
  const cpuMs = Math.round(performance.now() - t0)
  let spillMs = -1
  await client.begin(async (tx) => {
    await tx.unsafe("SET LOCAL work_mem = '64kB'")
    const t1 = performance.now()
    await tx.unsafe('SELECT count(*) FROM (SELECT x FROM generate_series(1, 1000000) x ORDER BY x DESC OFFSET 0) s')
    spillMs = Math.round(performance.now() - t1)
  })
  return { cpuMs, spillMs }
}
