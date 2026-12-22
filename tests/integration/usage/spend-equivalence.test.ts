import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import {
  completeProjectDailySpend,
  completeProjectSpend,
  completeTeammateModelMix,
  type SpendWindow,
} from '../../../server/usage/complete-spend'
import { PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import {
  allocateHierarchy,
  notChargeableNote,
  spendByActivity,
  spendByProject,
  spendBySurface,
  spendDaily,
  spendModelMix,
  spendModelSeries,
  surfaceLines,
  toDriverRows,
  toModelRows,
  type SpendClock,
  type SpendQuery,
  type SpendRow,
} from '../../../server/usage/spend'
import { clampedUsage } from '../../../server/reporting/engine/scope'
import { fetchProviderDayDetail } from '../../../server/usage/provider-day-detail'
import { isChargebackExemptOrg } from '../../../server/reconciliation/legacy-chargeback-heuristic'

let t: TestDb
let regionId = ''
let orgUnitId = ''
const tm: Record<'a' | 'b' | 'c' | 'n' | 'e', string> = { a: '', b: '', c: '', n: '', e: '' }
let regionE = ''
const proj: Record<'p1' | 'p2' | 'p3', string> = { p1: '', p2: '', p3: '' }
const INSTANCE = randomUUID()
const uu: Record<string, string> = {}

const TODAY = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
const d = (n: number): string => new Date(TODAY.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const iso = (day: string): string => `${day}T00:00:00.000Z`
const WIN: SpendWindow = { startIso: iso(d(30)), endIso: iso(d(0)) }
const CLOCK: SpendClock = { now: `${d(0)}T12:00:00.000Z`, today: d(0), settledThrough: d(2) }
const D = { billed: d(25), fallback: d(24), revised: d(23), otel: d(22), agentOnly: d(21), assigned: d(20), nfr: d(19), review2: d(18), partial: d(1) }

const q = (scope: SpendQuery['scope'], window = WIN): SpendQuery => ({ scope, window, clock: CLOCK })
const usd = (rows: SpendRow[]) => rows.reduce((a, r) => a + r.usd, 0)
const named = (rows: SpendRow[]) => Object.fromEntries(rows.filter((r) => r.dims.model).map((r) => [r.dims.model!, r.usd]))
const gapUsd = (rows: SpendRow[]) =>
  Object.fromEntries(rows.filter((r) => !r.dims.model).flatMap((r) => r.gaps.map((g) => [g.reason, g.usd])))
const cents = (n: number): number => Math.round(n * 100)
const shown = (rs: SpendRow[]) => rs.map((r) => [r.key, r.usd.toFixed(6), r.gaps.map((g) => [g.reason, g.usd.toFixed(6)])])

async function person(key: string): Promise<string> {
  const [r] = await t.db.insert(schema.teammate).values({ entraOid: `oid-sp-${key}`, email: `${key}@sp.test`, regionId, orgUnitId }).returning()
  return r!.id
}
async function project(code: string): Promise<string> {
  const [p] = await t.db.insert(schema.project).values({ code, codeHash: `h-${code.toLowerCase()}`, displayName: code, type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
  return p!.id
}
async function recon(teammateId: string, day: string, category: string, usdAmount: string, extra: { raw?: unknown; surfaces?: string[]; licenseOrg?: string } = {}) {
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId, provider: 'github', enterpriseRef: 'ent-sp', licenseOrg: extra.licenseOrg ?? 'org-sp', periodDate: day, category,
    scope: 'teammate', regionId, orgUnitId, actualQty: '100', actualUnitType: 'ai-credits', actualUsd: usdAmount,
    otelAttributedUsd: '0', deltaUsd: '0', spendClass: 'indicative', indicativeReason: 'copilot-pre-billing',
    disposition: 'untagged', status: 'proposed', raw: extra.raw ?? null, surfaces: extra.surfaces ?? null,
  })
}
async function fill(
  id: string, teammateId: string, day: string, tool: string, surface: string, cost: string,
  o: { projectId?: string; activity?: string; reason?: string | null; tokens?: bigint; preSplit?: boolean; children?: Array<[string, string, bigint]> } = {},
) {
  const [row] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId, regionId, orgUnitId, day, tool, surface, costUsd: cost, tokens: o.tokens ?? 0n,
    projectId: o.projectId ?? null, activity: o.activity ?? null, projectBasis: o.projectId ? 'person-tag' : null,
    modelGapReason: o.reason ?? null, preSurfaceSplit: o.preSplit ?? false,
  }).returning()
  uu[id] = row!.id
  for (const [model, c, tok] of o.children ?? []) {
    await t.db.insert(schema.unaccountedUsageModel).values({ unaccountedUsageId: row!.id, model, costUsd: c, tokens: tok })
  }
}
async function otel(teammateId: string, projectId: string, day: string, model: string, cost: string, tokens: bigint, activity: string | null, unpriced = false) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE, claudeSessionId: `conv-${randomUUID().slice(0, 8)}`, teammateId, projectId, regionId, orgUnitId,
    costOwningUnitId: orgUnitId, tool: 'claude-code', model, tokenType: 'output', tokens, costUsd: cost, activity,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${day}T12:00:00.000Z`), sourceRunId: randomUUID(),
    metadata: unpriced ? { cost_availability: 'rate-unavailable' } : null,
  })
}
async function billedFact(teammateId: string, day: string, surface: string, model: string, usdAmount: string) {
  await t.client`INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, cost_usd, dimension_source)
    VALUES ('github-billing', 'github', ${teammateId}::uuid, ${day}::date, 'copilot-cli', ${model}, ${`ai-credits-billed:${surface}`}, ${usdAmount}::numeric, 'ingest-snapshot')`
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  const [r] = await t.db.insert(schema.region).values({ code: 'spnd', displayName: 'SPND' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'spnd', code: 'spnd-bu', displayName: 'SPND', unitType: 'bu', isCostOwningUnit: true }).returning()
  orgUnitId = ou!.id
  for (const k of ['a', 'b', 'c', 'n'] as const) tm[k] = await person(k)
  proj.p1 = await project('SPND-1')
  proj.p2 = await project('SPND-2')
  proj.p3 = await project('SPND-3')
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-sp-a', teammateId: tm.a, projectCodeHash: 'h-spnd-1', rawProjectCode: 'SPND-1',
    tool: 'claude-code', sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date(`${d(40)}T00:00:00Z`), regionId, orgUnitId, costOwningUnitId: orgUnitId,
  })

  await recon(tm.a, D.billed, 'copilot_interactive', '20')
  await recon(tm.a, D.billed, 'copilot_code_review', '7')
  await fill('interactive', tm.a, D.billed, 'copilot-cli', 'interactive', '20', {
    projectId: proj.p1, activity: 'Build', tokens: 2000n, children: [['gpt-5.2', '12', 1200n], ['claude-sonnet-5', '8', 800n]],
  })
  await fill('review', tm.a, D.billed, 'copilot-cli', 'code-review', '7', {
    projectId: proj.p1, tokens: 700n, children: [['gpt-5.2', '4', 400n], ['claude-sonnet-5', '3', 300n]],
  })
  for (const [s, m, c] of [['interactive', 'gpt-5.2', '12'], ['interactive', 'claude-sonnet-5', '8'], ['code-review', 'gpt-5.2', '4'], ['code-review', 'claude-sonnet-5', '3']] as const) {
    await billedFact(tm.a, D.billed, s, m, c)
  }
  await recon(tm.a, D.fallback, 'copilot_interactive', '10', {
    raw: [{ record: { used_cli: true, used_copilot_code_review_active: true } }], surfaces: ['interactive', 'code-review'],
  })
  await fill('fallback', tm.a, D.fallback, 'copilot-cli', 'interactive', '10', { projectId: proj.p1, reason: 'provider-day-grain' })
  await recon(tm.a, D.revised, 'copilot_interactive', '6')
  await fill('revised', tm.a, D.revised, 'copilot-cli', 'interactive', '6', { projectId: proj.p1, reason: 'provider-revision-drift' })
  await otel(tm.a, proj.p1, D.otel, 'claude-fable-5', '3', 1000n, 'Build')
  await otel(tm.a, proj.p1, D.otel, 'claude-fable-5', '0', 500n, 'Build', true)
  await recon(tm.a, D.agentOnly, 'copilot_coding_agent', '9')
  await fill('assigned', tm.b, D.assigned, 'claude-code', 'interactive', '10', { reason: 'awaiting-provider-detail', tokens: 1000n })
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`INSERT INTO usage_assignment (status, created_by, from_day) VALUES ('active', ${tm.a}::uuid, ${d(40)}::date) RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj.p1}::uuid, 60)`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj.p2}::uuid, 40)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${tm.b}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })
  await recon(tm.n, D.nfr, 'copilot_interactive', '5', { licenseOrg: 'acme-nfr' })
  await fill('nfr', tm.n, D.nfr, 'copilot-cli', 'interactive', '5', { projectId: proj.p2, reason: 'provider-day-grain' })
  await recon(tm.c, D.billed, 'copilot_interactive', '8')
  await recon(tm.c, D.billed, 'copilot_code_review', '2')
  await recon(tm.c, D.billed, 'copilot_coding_agent', '4')
  await fill('c-interactive', tm.c, D.billed, 'copilot-cli', 'interactive', '8', { projectId: proj.p3, activity: 'Build' })
  await fill('c-review', tm.c, D.billed, 'copilot-cli', 'code-review', '2', { projectId: proj.p3 })
  await fill('c-agent', tm.c, D.billed, 'copilot-agent', 'coding-agent', '4', { projectId: proj.p3 })
  await fill('c-old-review', tm.c, D.review2, 'copilot-cli', 'code-review', '1', { projectId: proj.p3, preSplit: true })
  const [r2] = await t.db.insert(schema.region).values({ code: 'spnd2', displayName: 'SPND2' }).returning()
  regionE = r2!.id
  const [ou2] = await t.db.insert(schema.orgUnit).values({ regionId: regionE, path: 'spnd2', code: 'spnd2-bu', displayName: 'SPND2', unitType: 'bu', isCostOwningUnit: true }).returning()
  const [e] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-sp-e', email: 'e@sp.test', regionId: regionE, orgUnitId: ou2!.id }).returning()
  tm.e = e!.id
  const instE = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: instE, principalOid: 'oid-sp-e', teammateId: tm.e, projectCodeHash: 'h-spnd-1', rawProjectCode: 'SPND-1',
    tool: 'copilot-cli', sessionTokenHash: `tok-${instE}`, tsStart: new Date(`${d(40)}T00:00:00Z`), regionId: regionE, orgUnitId: ou2!.id,
  })
  const [uE] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId: tm.e, regionId: regionE, orgUnitId: ou2!.id, day: D.billed, tool: 'copilot-cli', surface: 'interactive', costUsd: '48.59', tokens: 0n,
  }).returning()
  for (const [model, c] of NAMED) {
    await t.db.insert(schema.unaccountedUsageModel).values({ unaccountedUsageId: uE!.id, model, costUsd: c, tokens: 100n })
  }
  for (const [model, c] of IDS) {
    await t.db.insert(schema.attributionRecord).values({
      instanceId: instE, claudeSessionId: `conv-${randomUUID().slice(0, 8)}`, teammateId: tm.e, regionId: regionE, orgUnitId: ou2!.id,
      tool: 'copilot-cli', model, tokenType: 'output', tokens: 100n, costUsd: c, fidelityTier: 'tier-1', costBasis: 'estimated',
      tsEvent: new Date(`${D.review2}T12:00:00.000Z`), sourceRunId: randomUUID(),
    })
  }
  await otel(tm.a, proj.p1, D.partial, 'claude-fable-5', '1', 100n, 'Build')
}, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

const NAMED: Array<[string, string]> = [
  ['GPT-6.1 Terra', '25.24'], ['GPT-6.1 Sol', '3.10'], ['GPT-6.2 Sol', '2.00'], ['Claude Opus 5.5', '6.00'], ['Claude Sonnet 5.5', '1.50'],
  ['Fusion (High): Claude Opus 5.5', '3.00'], ['Fusion (Standard): GPT-6.1 Terra', '2.00'], ['Code Review model', '5.00'], ['mai-code-2-flash', '0.75'],
]
const IDS: Array<[string, string]> = [
  ['gpt-6.1-terra', '4.17'], ['gpt-6.1-sol', '1.05'], ['gpt-6.2-sol', '0.50'], ['claude-opus-5-5', '1.00'], ['claude-opus-5.5', '0.25'], ['claude-sonnet-5-5', '0.50'],
]
const P1 = (): SpendQuery => q({ projectIds: [proj.p1] })

describe('spendModelMix conserves per model and matches the function it generalises', () => {
  it('P1: every model and every gap reason has its known amount', async () => {
    const { rows, totalUsd } = await spendModelMix(t.db, P1())
    expect(named(rows)).toEqual({ 'gpt-5.2': 16, 'claude-sonnet-5': 11, 'claude-fable-5': 4 })
    expect(gapUsd(rows)).toEqual({ 'provider-day-grain': 10, 'provider-revision-drift': 6, 'awaiting-provider-detail': 6 })
    expect(totalUsd).toBeCloseTo(53, 6)
    expect(rows.filter((r) => !r.dims.model).every((r) => !r.measured)).toBe(true)
    expect(rows.filter((r) => r.dims.model).every((r) => r.measured)).toBe(true)
  })
  it('counts tokens, interactions and unpriced tokens, and says which sources are in a row', async () => {
    const { rows } = await spendModelMix(t.db, P1())
    const fable = rows.find((r) => r.dims.model === 'claude-fable-5')!
    expect(fable.tokens).toBe(1600)
    expect(fable.unpricedTokens).toBe(500)
    expect(fable.interactions).toBe(3)
    expect(fable.sources).toEqual(['claude-code'])
    const gpt = rows.find((r) => r.dims.model === 'gpt-5.2')!
    expect(gpt.sources).toEqual(['copilot-code-review', 'copilot-interactive'])
  })
  it('the page rows carry the capability copy of their gap as the note, and none on a measured row', async () => {
    const { rows } = await spendModelMix(t.db, P1())
    const page = toModelRows(rows)
    expect(page.filter((r) => r.gap_reason === null).every((r) => r.note === undefined)).toBe(true)
    const dayGrain = page.find((r) => r.gap_reason === 'provider-day-grain')!
    expect(dayGrain.note).toBe(PROVIDER_CAPABILITIES['copilot-interactive'].copy.dayGrainRemainder)
    expect(page.reduce((a, r) => a + Number(r.cost_usd), 0)).toBeCloseTo(53, 2)
  })
  it('equals completeTeammateModelMix for a person', async () => {
    const old = await completeTeammateModelMix(t.db, tm.a, WIN)
    const { rows, totalUsd } = await spendModelMix(t.db, q({ teammateId: tm.a }))
    expect(rows.map((r) => [r.key, r.usd.toFixed(2)])).toEqual(old.rows.map((r) => [r.key, r.cost_usd]))
    expect(totalUsd).toBeCloseTo(old.totalUsd, 6)
  })
  it('a split assignment adds back: P1 and P2 hold B\'s 10 as 6 and 4', async () => {
    const p2 = await spendModelMix(t.db, q({ projectIds: [proj.p2] }))
    expect(gapUsd(p2.rows)['awaiting-provider-detail']).toBeCloseTo(4, 6)
    expect(p2.totalUsd).toBeCloseTo(9, 6)
  })
  it('returns the floor disclosure with the rows', async () => {
    expect((await spendModelMix(t.db, P1())).floor).toEqual({ archivedThrough: null, windowReachesBelow: false })
  })
})

describe('spendModelSeries', () => {
  it('has the known amount at each (day, model)', async () => {
    const [{ rows }] = await spendModelSeries(t.db, P1())
    const at = (day: string) => Object.fromEntries(rows.filter((r) => r.dims.day === day).map((r) => [r.dims.model, r.usd]))
    expect(at(D.billed)).toEqual({ 'gpt-5.2': 16, 'claude-sonnet-5': 11 })
    expect(at(D.fallback)).toEqual({ 'Copilot day-grain money': 10 })
    expect(at(D.otel)).toEqual({ 'claude-fable-5': 3 })
  })
  it('a day after the settled day is partial, the rest are not', async () => {
    const [{ rows }] = await spendModelSeries(t.db, P1())
    expect(rows.filter((r) => r.partial).map((r) => r.dims.day)).toEqual([D.partial])
  })
  it('two windows in one read are row for row what each returns alone', async () => {
    const a: SpendWindow = { startIso: iso(d(26)), endIso: iso(d(22)) }
    const b: SpendWindow = { startIso: iso(d(24)), endIso: iso(d(18)) }
    const pair = await spendModelSeries(t.db, P1(), [a, b])
    const alone = await Promise.all([a, b].map((w) => spendModelSeries(t.db, q({ projectIds: [proj.p1] }, w), [w])))
    expect(pair.map((r) => r.rows)).toEqual(alone.map((r) => r[0]!.rows))
  })
})

describe('spendBySurface keeps the guards and returns the unsplit remainder', () => {
  it('P1: interactive 26, review 7, and the fallback day unsplit (10), never labelled', async () => {
    const { rows, personDays } = await spendBySurface(t.db, P1())
    expect(Object.fromEntries(rows.map((r) => [r.key, r.usd]))).toEqual({ interactive: 26, 'code-review': 7, unsplit: 10 })
    expect(rows.find((r) => r.key === 'unsplit')!.gaps).toEqual([{ reason: 'app-priced-day', usd: 10 }])
    expect(personDays.map((p) => [p.day, p.surface, p.usd]).sort()).toEqual(
      [[D.billed, 'code-review', 7], [D.billed, 'interactive', 20], [D.fallback, 'unsplit', 10], [D.revised, 'interactive', 6]].sort(),
    )
    expect(usd(rows)).toBeCloseTo(43, 6)
  })
  it('the page lines leave the whole split out for P1, which has an unsplit day', async () => {
    expect(surfaceLines((await spendBySurface(t.db, P1())).rows)).toBeNull()
  })
  it('P3 splits fully and its page lines add to the cent', async () => {
    const { rows } = await spendBySurface(t.db, q({ projectIds: [proj.p3] }))
    const lines = surfaceLines(rows)
    expect(lines).not.toBeNull()
    expect(Object.fromEntries(lines!.map((l) => [l.surface, cents(Number(l.cost_usd))]))).toEqual({ interactive: 800, 'code-review': 300, 'coding-agent': 400 })
    expect(Object.fromEntries(rows.map((r) => [r.key, r.usd]))).toEqual({ interactive: 8, 'code-review': 3, 'coding-agent': 4 })
  })
  it('the totals added up by the database are the person-days added up, for every project and person', async () => {
    const scopes = [...Object.values(proj).map((id) => ({ projectIds: [id] })), ...Object.values(tm).map((id) => ({ teammateId: id }))]
    let split = 0
    for (const scope of scopes) {
      const days = await spendBySurface(t.db, q(scope))
      const totals = await spendBySurface(t.db, q(scope), { totalsOnly: true })
      expect(shown(totals.rows)).toEqual(shown(days.rows))
      expect(totals.floor).toEqual(days.floor)
      split += totals.rows.length
    }
    expect(split).toBeGreaterThan(6)
  })
  it('splits each person of a project on their own: one unsplit day leaves the money of another person on that day split', async () => {
    const [x, y] = [await person('x'), await person('y')]
    await recon(x, D.billed, 'copilot_interactive', '5')
    await recon(x, D.billed, 'copilot_code_review', '1')
    await recon(x, D.billed, 'copilot_coding_agent', '2')
    await fill('x-interactive', x, D.billed, 'copilot-cli', 'interactive', '5', { projectId: proj.p3 })
    await fill('x-review', x, D.billed, 'copilot-cli', 'code-review', '1', { projectId: proj.p3 })
    await fill('x-agent', x, D.billed, 'copilot-agent', 'coding-agent', '2', { projectId: proj.p3 })
    await recon(y, D.billed, 'copilot_interactive', '10', {
      raw: [{ record: { used_cli: true, used_copilot_code_review_active: true } }], surfaces: ['interactive', 'code-review'],
    })
    await fill('y-label', y, D.billed, 'copilot-cli', 'interactive', '10', { projectId: proj.p3, reason: 'provider-day-grain' })
    try {
      const days = await spendBySurface(t.db, q({ projectIds: [proj.p3] }))
      const totals = await spendBySurface(t.db, q({ projectIds: [proj.p3] }), { totalsOnly: true })
      const want = { interactive: 13, 'code-review': 4, 'coding-agent': 6, unsplit: 10 }
      for (const { rows } of [days, totals]) expect(Object.fromEntries(rows.map((r) => [r.key, r.usd]))).toEqual(want)
      expect(days.personDays.filter((p) => p.surface === 'unsplit').map((p) => p.teammateId)).toEqual([y])
    } finally {
      await t.client`DELETE FROM unaccounted_usage WHERE teammate_id IN (${x}::uuid, ${y}::uuid)`
      await t.client`DELETE FROM reconciliation_record WHERE teammate_id IN (${x}::uuid, ${y}::uuid)`
    }
  })
  it('an unsplit day is unsplit for every kind of work on it', async () => {
    await t.client`UPDATE unaccounted_usage SET activity = 'Design' WHERE id = ${uu.fallback}::uuid`
    try {
      const { personDays } = await spendBySurface(t.db, P1(), { byActivity: true })
      expect(personDays.filter((p) => p.day === D.fallback)).toEqual([{ teammateId: tm.a, day: D.fallback, activity: 'Design', surface: 'unsplit', usd: 10 }])
    } finally {
      await t.client`UPDATE unaccounted_usage SET activity = NULL WHERE id = ${uu.fallback}::uuid`
    }
  })
  it('a person reads their own surfaces', async () => {
    const { rows } = await spendBySurface(t.db, q({ teammateId: tm.a }))
    expect(Object.fromEntries(rows.map((r) => [r.key, r.usd]))).toEqual({ interactive: 26, 'code-review': 7, 'coding-agent': 9, unsplit: 10 })
  })
})

describe('spendDaily and spendByProject', () => {
  it('P1 per day has the known amounts and the filling day is partial', async () => {
    const { rows } = await spendDaily(t.db, P1())
    expect(Object.fromEntries(rows.map((r) => [r.dims.day, r.usd]))).toEqual({
      [D.billed]: 27, [D.fallback]: 10, [D.revised]: 6, [D.otel]: 3, [D.assigned]: 6, [D.partial]: 1,
    })
    expect(rows.filter((r) => r.partial).map((r) => r.dims.day)).toEqual([D.partial])
    const fb = rows.find((r) => r.dims.day === D.fallback)!
    expect(fb.gaps).toEqual([{ reason: 'provider-day-grain', usd: 10 }])
  })
  it('many projects in one read equal completeProjectDailySpend', async () => {
    const ids = [proj.p1, proj.p2, proj.p3]
    const { rows } = await spendDaily(t.db, q({ projectIds: ids }))
    const old = await completeProjectDailySpend(t.db, WIN, { projectIds: ids })
    const mine = new Map<string, Array<[string, number]>>()
    for (const r of rows) mine.set(r.dims.project!, [...(mine.get(r.dims.project!) ?? []), [r.dims.day!, r.usd]])
    expect([...mine.keys()].sort()).toEqual([...old.keys()].sort())
    for (const [id, days] of old) expect(mine.get(id)!.map(([day, u]) => [day, u.toFixed(2)])).toEqual(days.map((x) => [x.day, x.costUsd.toFixed(2)]))
  })
  it('per project: P1 53, P2 9, P3 15, and equal to completeProjectSpend', async () => {
    const ids = [proj.p1, proj.p2, proj.p3]
    const { rows } = await spendByProject(t.db, q({ projectIds: ids }))
    expect(Object.fromEntries(rows.map((r) => [r.key, r.usd]))).toEqual({ [proj.p1]: 53, [proj.p2]: 9, [proj.p3]: 15 })
    const old = await completeProjectSpend(t.db, WIN, { projectIds: ids })
    for (const r of rows) {
      expect(r.usd).toBeCloseTo(old.get(r.key)!.costUsd, 6)
      expect(r.tokens).toBe(old.get(r.key)!.tokens)
    }
  })
  it('a region clamp keeps the billed-only amount as money on no project, and the total adds up', async () => {
    const clamp = clampedUsage(sql`u.region_id = ${regionId}::uuid`)
    const { rows } = await spendByProject(t.db, q({ clamp }))
    const m = Object.fromEntries(rows.map((r) => [r.key, r.usd]))
    expect(m).toEqual({ [proj.p1]: 53, [proj.p2]: 9, [proj.p3]: 15, __no_project: 9 })
    expect(rows.find((r) => r.key === '__no_project')!.gaps).toEqual([{ reason: 'provider-day-grain', usd: 9 }])
    expect(usd(rows)).toBeCloseTo(86, 6)
  })
  it('a person: A\'s own 47 on P1 and 9 on none', async () => {
    const { rows } = await spendByProject(t.db, q({ teammateId: tm.a }))
    expect(Object.fromEntries(rows.map((r) => [r.key, r.usd]))).toEqual({ [proj.p1]: 47, __no_project: 9 })
  })
  it('people admission is passed through: a scope that admits nobody reads nothing', async () => {
    const { rows } = await spendByProject(t.db, q({ projectIds: [proj.p1], people: sql`FALSE` }))
    expect(rows).toEqual([])
  })
  it('an empty project list returns nothing without a read', async () => {
    expect((await spendDaily(t.db, q({ projectIds: [] }))).rows).toEqual([])
  })
})

describe('spendByActivity', () => {
  it('P1: the default Review applies to the measured review row only, after the person\'s own tag', async () => {
    const { rows } = await spendByActivity(t.db, P1())
    expect(Object.fromEntries(rows.map((r) => [r.dims.activity ?? '__none', r.usd]))).toEqual({ build: 24, review: 7, __none: 22 })
    expect(usd(rows)).toBeCloseTo(53, 6)
    const none = rows.find((r) => r.dims.activity === null)!
    expect(none.label).toBe('Kind of work not given')
  })
  it('the Review default moves money out of "Kind of work not given" and nothing else', async () => {
    const { rows } = await spendByActivity(t.db, P1())
    const m = Object.fromEntries(rows.map((r) => [r.dims.activity ?? '__none', r.usd]))
    expect(m.__none! + m.review!).toBeCloseTo(29, 6)
  })
  it('P3: a review row from before the surface split is not measured, so it stays without a kind of work', async () => {
    const { rows } = await spendByActivity(t.db, q({ projectIds: [proj.p3] }))
    expect(Object.fromEntries(rows.map((r) => [r.dims.activity ?? '__none', r.usd]))).toEqual({ build: 8, review: 2, __none: 5 })
  })
  it('a row with a kind of work of its own keeps it: tagged review stays where the person put it', async () => {
    await t.client`UPDATE unaccounted_usage SET activity = 'Design' WHERE id = ${uu.review}::uuid`
    try {
      const { rows } = await spendByActivity(t.db, P1())
      const m = Object.fromEntries(rows.map((r) => [r.dims.activity ?? '__none', r.usd]))
      expect(m.review).toBeUndefined()
      expect(m.design).toBeCloseTo(7, 6)
    } finally {
      await t.client`UPDATE unaccounted_usage SET activity = NULL WHERE id = ${uu.review}::uuid`
    }
  })
})

describe('a model has one key whatever name the provider used', () => {
  it('display names and ids collapse to one row with the summed amount, Fusion tiers as qualifiers', async () => {
    const { rows, totalUsd } = await spendModelMix(t.db, q({ teammateId: tm.e }))
    expect(Object.fromEntries(Object.entries(named(rows)).map(([k, v]) => [k, cents(v) / 100]))).toEqual({
      'gpt-6.1-terra': 31.41, 'gpt-6.1-sol': 4.15, 'gpt-6.2-sol': 2.5, 'claude-opus-5-5': 10.25,
      'claude-sonnet-5-5': 2, 'copilot-code-review': 5, 'mai-code-2-flash': 0.75,
    })
    expect(totalUsd).toBeCloseTo(56.06, 6)
    expect(rows.find((r) => r.dims.model === 'claude-opus-5-5')!.qualifiers).toEqual(['High'])
    expect(rows.find((r) => r.dims.model === 'gpt-6.1-terra')!.qualifiers).toEqual(['Standard'])
    expect(rows.find((r) => r.dims.model === 'copilot-code-review')!.label).toBe('Copilot code review')
  })
  it('the day series and a region clamp agree, and toDriverRows shows one line per model', async () => {
    const [{ rows: series }] = await spendModelSeries(t.db, q({ teammateId: tm.e }))
    expect(series.filter((r) => r.dims.model === 'claude-opus-5-5').reduce((a, r) => a + r.usd, 0)).toBeCloseTo(10.25, 6)
    const clamp = clampedUsage(sql`u.region_id = ${regionE}::uuid`)
    const region = await spendModelMix(t.db, q({ clamp }))
    expect(named(region.rows)['gpt-6.1-terra']).toBeCloseTo(31.41, 6)
    expect(toDriverRows(region.rows).filter((r) => r.dims?.model === 'gpt-6.1-terra')).toHaveLength(1)
  })
})

describe('across cards: the same model on the same day is one amount', () => {
  it('Top models, the day series, the surface split and the provider-day detail agree for the billed day', async () => {
    const day: SpendWindow = { startIso: iso(D.billed), endIso: iso(d(24)) }
    const scope = { projectIds: [proj.p1] }
    const mix = await spendModelMix(t.db, q(scope, day))
    const [series] = await spendModelSeries(t.db, q(scope, day))
    const surfaces = await spendBySurface(t.db, q(scope, day))
    const detail = await Promise.all([uu.interactive, uu.review].map((id) => fetchProviderDayDetail(t.db, tm.a, id!)))
    const fromDetail: Record<string, number> = {}
    for (const dd of detail) for (const m of dd!.by_model) fromDetail[m.model!] = (fromDetail[m.model!] ?? 0) + Number(m.cost_usd)
    expect(fromDetail).toEqual({ 'gpt-5.2': 16, 'claude-sonnet-5': 11 })
    expect(named(mix.rows)).toEqual(fromDetail)
    expect(Object.fromEntries(series.rows.map((r) => [r.dims.model, r.usd]))).toEqual(fromDetail)
    expect(usd(surfaces.rows)).toBeCloseTo(27, 6)
    expect(usd(mix.rows)).toBeCloseTo(usd(surfaces.rows), 6)
  })
  it('cents are cut person-day, then surface, then model, so every card shows one cent amount', async () => {
    const cells = [
      { teammateId: tm.a, day: D.billed, surface: 'interactive', model: 'gpt-5.2', usd: 12 },
      { teammateId: tm.a, day: D.billed, surface: 'interactive', model: 'claude-sonnet-5', usd: 8 },
      { teammateId: tm.a, day: D.billed, surface: 'code-review', model: 'gpt-5.2', usd: 4 },
      { teammateId: tm.a, day: D.billed, surface: 'code-review', model: 'claude-sonnet-5', usd: 3 },
    ]
    const cut = allocateHierarchy(cells)
    const bySurface = (s: string) => cut.filter((c) => c.surface === s).reduce((a, c) => a + c.cents, 0)
    const byModel = (m: string) => cut.filter((c) => c.model === m).reduce((a, c) => a + c.cents, 0)
    expect(bySurface('interactive')).toBe(2000)
    expect(bySurface('code-review')).toBe(700)
    expect(byModel('gpt-5.2')).toBe(1600)
    expect(byModel('claude-sonnet-5')).toBe(1100)
  })
})

describe('an NFR organisation', () => {
  it('its Copilot money is attributed like any other, and the copy says it is not chargeable', async () => {
    const p2 = await spendModelMix(t.db, q({ projectIds: [proj.p2] }))
    expect(gapUsd(p2.rows)['provider-day-grain']).toBeCloseTo(5, 6)
    const mode = isChargebackExemptOrg('acme-nfr', new Set()) ? 'pool-utilisation' : 'chargeback'
    expect(mode).toBe('pool-utilisation')
    const sources = p2.rows.find((r) => r.gaps.some((g) => g.reason === 'provider-day-grain'))!.sources
    expect(notChargeableNote(sources, mode)).toMatch(/No chargeable Copilot organisation/)
    expect(notChargeableNote(sources, 'chargeback')).toBeNull()
  })
  it('a day-grain remainder wears the capability copy, chosen from the row\'s own gap', async () => {
    const { rows } = await spendModelMix(t.db, P1())
    const dg = toDriverRows(rows).find((r) => r.gap_reason === 'provider-day-grain')!
    expect(dg.note).toMatch(/only the day's total/)
    const drift = toDriverRows(rows).find((r) => r.gap_reason === 'provider-revision-drift')!
    expect(drift.note).toMatch(/revised this day/)
    expect(toDriverRows(rows).reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 9)
  })
})

describe('the settled rollup and the live lane answer the same', () => {
  beforeAll(async () => { await buildUsageRollup(t.db) }, 120_000)
  const gate = { settledThrough: d(1), todayUtc: d(0) }

  it('a person, gated, equals the same read live', async () => {
    const live = await spendModelMix(t.db, q({ teammateId: tm.a }))
    const gated = await spendModelMix(t.db, q({ teammateId: tm.a, gate }))
    expect(gated.rows.map((r) => [r.key, r.usd.toFixed(2), r.tokens])).toEqual(live.rows.map((r) => [r.key, r.usd.toFixed(2), r.tokens]))
  })
  it('a region, gated, equals the same read live, per day', async () => {
    const clamp = clampedUsage(sql`u.region_id = ${regionId}::uuid`)
    const live = await spendDaily(t.db, q({ clamp }))
    const gated = await spendDaily(t.db, q({ clamp, gate }))
    expect(gated.rows.map((r) => [r.dims.day, r.usd.toFixed(2)])).toEqual(live.rows.map((r) => [r.dims.day, r.usd.toFixed(2)]))
    expect(usd(gated.rows)).toBeCloseTo(86, 6)
  })
  it('one project on the rollup basis equals its live read', async () => {
    const live = await spendByProject(t.db, q({ projectIds: [proj.p1, proj.p3] }))
    const basis = await spendByProject(t.db, q({ projectIds: [proj.p1, proj.p3], basis: gate }))
    expect(basis.rows.map((r) => [r.key, r.usd.toFixed(2)])).toEqual(live.rows.map((r) => [r.key, r.usd.toFixed(2)]))
  })
})

describe('a stale rollup', () => {
  it('review ahead of the settled lane leaves that person-day unsplit with its reason, never negative', async () => {
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd * 0.2 WHERE teammate_id = ${tm.a}::uuid AND day = ${D.billed}::date AND tool = 'copilot-cli'`
    try {
      const { rows } = await spendBySurface(t.db, q({ teammateId: tm.a, gate: { settledThrough: d(1), todayUtc: d(0) } }))
      const m = Object.fromEntries(rows.map((r) => [r.key, r.usd]))
      expect(m['code-review']).toBeUndefined()
      expect(m.unsplit).toBeCloseTo(0.2 * 27 + 10, 6)
      expect(rows.find((r) => r.key === 'unsplit')!.gaps.map((g) => g.reason).sort()).toEqual(['app-priced-day', 'stale-rollup'])
      const totals = await spendBySurface(t.db, q({ teammateId: tm.a, gate: { settledThrough: d(1), todayUtc: d(0) } }), { totalsOnly: true })
      expect(shown(totals.rows)).toEqual(shown(rows))
    } finally {
      await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd / 0.2 WHERE teammate_id = ${tm.a}::uuid AND day = ${D.billed}::date AND tool = 'copilot-cli'`
    }
  })
})

describe('the floor disclosure', () => {
  it('says where the archive begins and whether the window reaches below it', async () => {
    await t.client`UPDATE provider_usage_archive_state SET archived_through = ${d(26)}::date WHERE id = 'singleton'`
    try {
      const { floor } = await spendModelMix(t.db, q({ teammateId: tm.a }))
      expect(floor).toEqual({ archivedThrough: d(26), windowReachesBelow: true })
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })
})
