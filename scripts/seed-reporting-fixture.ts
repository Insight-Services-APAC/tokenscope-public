import { createHash, randomUUID } from 'node:crypto'
import type postgres from 'postgres'
import { createWorkerDb } from '../server/db/worker-db'
import { currentServerDeployEnv, isDemoCapableEnv } from '../shared/env/deploy-env'
import { costCentreBudgetState } from '../shared/reports/types'
import { runProviderTransform } from '../server/workers/provider-transform'
import { reconcileUnaccountedUsage } from '../server/usage/unaccounted-reconciliation'

const MARK = 'reporting-fixture'
const ANTHROPIC_SOURCE = 'anthropic-analytics-api:reporting-fixture'
const GH_ENTERPRISE_REF = 'reporting-fixture-enterprise'
const GH_SOURCE = `copilot-consumption:${GH_ENTERPRISE_REF}`

const DAYS_BACK = 75

const DAILY_TARGET_USD = 2_900
const RAMP_START = 0.78
const RAMP_END = 1.3

const WEEKDAY_FACTOR = [0.16, 1.05, 1.12, 1.15, 1.1, 0.94, 0.24]

const AIC_USD_RATE = 0.04
const COPILOT_SEAT_USD = 39

const MODELS = [
  { name: 'claude-fable-5', usdPerMtok: 30, tier: 'frontier' },
  { name: 'claude-opus-5', usdPerMtok: 22.5, tier: 'frontier' },
  { name: 'claude-opus-4-8', usdPerMtok: 18, tier: 'frontier' },
  { name: 'claude-sonnet-5', usdPerMtok: 4.5, tier: 'mid' },
  { name: 'claude-haiku-4-5', usdPerMtok: 0.9, tier: 'economy' },
] as const
type TierKey = 'frontier' | 'mid' | 'economy'
const FRONTIER = MODELS.filter((m) => m.tier === 'frontier')
const MID = MODELS.filter((m) => m.tier === 'mid')
const ECONOMY = MODELS.filter((m) => m.tier === 'economy')

const COPILOT_MODELS = ['gpt-5', 'gpt-5-mini', 'gpt-4o', 'claude-sonnet-4-5']

const DRIFT_SPLIT = [
  { model: 'claude-fable-5', apiUsd: 2, otelUsd: 5 },
  { model: 'claude-sonnet-5', apiUsd: 20, otelUsd: 4 },
  { model: 'claude-haiku-4-5', apiUsd: 6, otelUsd: 1 },
] as const

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rnd = mulberry32(20260803)
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!
const between = (lo: number, hi: number): number => lo + rnd() * (hi - lo)
const round2 = (n: number): number => Math.round(n * 100) / 100

function assertLocalOnly(url: string): void {
  const env = currentServerDeployEnv()
  if (env !== 'local') {
    console.error(
      `\nREFUSING TO RUN.\n` +
        `  deploy env resolved to '${env}', and this fixture is local-only.\n` +
        `  It deletes every spend row in a four-month range and writes tens of\n` +
        `  thousands of synthetic ones. There is no override flag, by design.\n` +
        (isDemoCapableEnv(env)
          ? `  ('${env}' is demo-capable for the narrower seeders, but not for this one.)\n`
          : ''),
    )
    process.exit(1)
  }
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    console.error('\nREFUSING TO RUN: DATABASE_URL is not a parseable URL.\n')
    process.exit(1)
    return
  }
  const bare = host.replace(/^\[|\]$/g, '')
  const loopback = bare === 'localhost' || /^127\./.test(bare) || bare === '::1'
  if (!loopback && (bare.includes('.') || bare.includes(':'))) {
    console.error(
      `\nREFUSING TO RUN.\n` +
        `  DATABASE_URL host '${host}' is a fully-qualified name, which is what a\n` +
        `  managed/remote Postgres looks like. Local dev is loopback or a compose\n` +
        `  service name. There is no override flag, by design.\n`,
    )
    process.exit(1)
  }
}

type Sql = postgres.Sql<Record<string, unknown>>

async function bulkInsert(
  sql: Sql,
  table: string,
  cols: readonly string[],
  casts: readonly string[],
  rows: readonly unknown[][],
): Promise<number> {
  if (rows.length === 0) return 0
  const perRow = cols.length
  const chunk = Math.max(1, Math.floor(60_000 / perRow))
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk)
    const params: unknown[] = []
    const tuples = slice.map((r) => {
      const ph = r.map((v, c) => {
        params.push(v)
        return `$${params.length}${casts[c] ? `::${casts[c]}` : ''}`
      })
      return `(${ph.join(',')})`
    })
    await sql.unsafe(
      `INSERT INTO ${table} (${cols.join(',')}) VALUES ${tuples.join(',')}`,
      params as never[],
    )
  }
  return rows.length
}

const dayKey = (d: Date): string => d.toISOString().slice(0, 10)
function addDays(d: Date, n: number): Date {
  const out = new Date(d)
  out.setUTCDate(out.getUTCDate() + n)
  return out
}
const monthKey = (iso: string): string => iso.slice(0, 7)

interface CostCentreSpec {
  regionCode: string
  code: string
  name: string
  headcount: number
  ccTarget: number | null
  exempt?: boolean
}

const COST_CENTRES: CostCentreSpec[] = [
  { regionCode: 'apac', code: 'apac-cto', name: 'APAC · CTO', headcount: 14, ccTarget: 1.12 },
  { regionCode: 'apac', code: 'apac-mpo', name: 'APAC · Modern Platform & Operations', headcount: 17, ccTarget: 0.88 },
  { regionCode: 'apac', code: 'apac-aiad', name: 'APAC · AI Apps & Data', headcount: 24, ccTarget: 0.63 },
  { regionCode: 'apac', code: 'apac-ms', name: 'APAC · Managed Services', headcount: 15, ccTarget: 0.41 },
  { regionCode: 'apac', code: 'apac-presales', name: 'APAC · Presales', headcount: 14, ccTarget: 0.94 },
  { regionCode: 'north-america', code: 'na-fieldeng', name: 'NA · Field Engineering', headcount: 18, ccTarget: 0.72 },
  { regionCode: 'north-america', code: 'na-modernwork', name: 'NA · Modern Work', headcount: 14, ccTarget: 1.04 },
  { regionCode: 'north-america', code: 'na-security', name: 'NA · Security', headcount: 13, ccTarget: null },
  { regionCode: 'north-america', code: 'na-partner', name: 'NA · Partner Solutions', headcount: 13, ccTarget: 0.55 },
  { regionCode: 'emea', code: 'emea-cto', name: 'EMEA · CTO', headcount: 14, ccTarget: 0.86 },
  { regionCode: 'emea', code: 'emea-dataai', name: 'EMEA · Data & AI', headcount: 13, ccTarget: 0.68 },
  { regionCode: 'emea', code: 'emea-cloud', name: 'EMEA · Cloud Platform', headcount: 11, ccTarget: 0.35, exempt: true },
]

const UNPLACED_HEADCOUNT = 12
const DEMO_HEADCOUNT = 6

interface ProjectSpec {
  code: string
  name: string
  cc: string
  type: 'billable' | 'pursuit' | 'internal'
  projTarget: number | null
}

const PROJECTS: ProjectSpec[] = [
  { code: 'FX-TSS', name: 'TokenScope Support', cc: 'apac-cto', type: 'internal', projTarget: 0.87 },
  { code: 'FX-ITL', name: 'Internal Tooling', cc: 'apac-cto', type: 'internal', projTarget: null },
  { code: 'FX-DPM', name: 'Data Platform Migration', cc: 'apac-mpo', type: 'billable', projTarget: 1.14 },
  { code: 'FX-INC', name: 'Incident Response', cc: 'apac-mpo', type: 'internal', projTarget: 0.62 },
  { code: 'FX-AIP', name: 'APAC Internal Projects', cc: 'apac-aiad', type: 'internal', projTarget: 0.97 },
  { code: 'FX-CZ', name: 'Customer Zero', cc: 'apac-aiad', type: 'pursuit', projTarget: null },
  { code: 'FX-SBX', name: 'Sandbox Experiments', cc: 'apac-aiad', type: 'internal', projTarget: 0.44 },
  { code: 'FX-FSP', name: 'Foundation Scholarship Portal', cc: 'apac-ms', type: 'billable', projTarget: 0.71 },
  { code: 'FX-Q2P', name: 'APAC Q2 Solutions Presales', cc: 'apac-presales', type: 'pursuit', projTarget: 1.06 },
  { code: 'FX-NFE', name: 'NA Field Enablement', cc: 'na-fieldeng', type: 'internal', projTarget: null },
  { code: 'FX-CXD', name: 'Client X Delivery', cc: 'na-fieldeng', type: 'billable', projTarget: 0.48 },
  { code: 'FX-CPR', name: 'Copilot Rollout', cc: 'na-modernwork', type: 'internal', projTarget: 0.83 },
  { code: 'FX-SAR', name: 'Security Audit Remediation', cc: 'na-security', type: 'billable', projTarget: null },
  { code: 'FX-PDE', name: 'Partner Demo Environments', cc: 'na-partner', type: 'pursuit', projTarget: 0.71 },
  { code: 'FX-ATL', name: 'Atlas', cc: 'emea-cto', type: 'billable', projTarget: 1.21 },
  { code: 'FX-DOC', name: 'Docs Refresh', cc: 'emea-cto', type: 'internal', projTarget: null },
  { code: 'FX-EPS', name: 'EMEA Presales Support', cc: 'emea-dataai', type: 'pursuit', projTarget: 0.79 },
  { code: 'FX-BRC', name: 'Billing Reconciliation', cc: 'emea-dataai', type: 'internal', projTarget: 0.55 },
  { code: 'FX-OAU', name: 'Onboarding Automation', cc: 'emea-cloud', type: 'billable', projTarget: 0.34 },
  { code: 'FX-MGA', name: 'Migration Assist', cc: 'demo-delta', type: 'billable', projTarget: 0.9 },
]

const GIVEN = [
  'Ahmed', 'Amila', 'Aoife', 'Arjun', 'Astrid', 'Bianca', 'Callum', 'Camila', 'Chen', 'Dana',
  'Diego', 'Elena', 'Emeka', 'Fatima', 'Felix', 'Grace', 'Hana', 'Hiroshi', 'Ingrid', 'Isabel',
  'Jonas', 'Kaito', 'Kwame', 'Lars', 'Lena', 'Liam', 'Lucia', 'Malik', 'Marta', 'Mateo',
  'Mei', 'Nadia', 'Niamh', 'Omar', 'Oskar', 'Paulo', 'Petra', 'Rafael', 'Rania', 'Ravi',
  'Rohan', 'Sanjay', 'Sarah', 'Simone', 'Sofia', 'Tomas', 'Tariq', 'Uma', 'Viktor', 'Wei',
  'Yara', 'Yuki', 'Zainab', 'Zoe', 'Bruno', 'Clara', 'Dmitri', 'Esther', 'Farid', 'Greta',
]
const FAMILY = [
  'Andersen', 'Bakker', 'Brennan', 'Chen', 'Correia', 'Duarte', 'Ferreira', 'Fitzgerald', 'Gallagher',
  'Haddad', 'Hawkshaw', 'Ibrahim', 'Ivanova', 'Jensen', 'Kowalski', 'Kimura', 'Laurent', 'Lindqvist',
  'Marshall', 'Mbeki', 'Mukherji', 'Nakamura', 'Novak', 'Okafor', 'Osei', 'Petrov', 'Raghunathan',
  'Rahman', 'Ramirez', 'Rossi', 'Santos', 'Schmidt', 'Sikalo', 'Silva', 'Sorensen', 'Tanaka',
  'Vogt', 'Whitfield', 'Yilmaz', 'Youssef', 'Zhang', 'Ziegler', 'Novotny', 'Karlsson', 'Moreau',
]

interface Person {
  id: string
  email: string
  name: string
  regionId: string | null
  homeRegionId: string
  orgUnitId: string
  couId: string | null
  unplaced: boolean
  rank: number
  share: number
  activeP: number
  emitter: boolean
  selfBilled: boolean
  exempt: boolean
  otelShare: number
  taggingRate: number
  tierMix: Record<TierKey, number>
  projectIds: string[]
  usesChat: boolean
  usesOffice: boolean
  usesCopilot: boolean
  usesCopilotAgent: boolean
  ghOrg: number
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL is not set.')
    process.exit(1)
    return
  }
  assertLocalOnly(url)

  // why(rls): the worker-lane handle carries the estate-wide RLS identity and the UTC pin that runProviderTransform and reconcileUnaccountedUsage need
  const { client: sql, db } = await createWorkerDb(url, { max: 1, idle_timeout: 10 })
  const t0 = Date.now()

  const today = new Date(`${dayKey(new Date())}T00:00:00.000Z`)
  const rangeStart = addDays(today, -DAYS_BACK)
  const currentMonth = dayKey(today).slice(0, 7)
  const rangeEndExclusive = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1),
  )
  const days: Date[] = []
  for (let d = new Date(rangeStart); d <= today; d = addDays(d, 1)) days.push(new Date(d))
  const months = [...new Set(days.map((d) => monthKey(dayKey(d))))]

  console.warn(
    `[fixture] window ${dayKey(rangeStart)} → ${dayKey(today)} (${days.length} days, ` +
      `months ${months.join(', ')}); wipe range ends ${dayKey(rangeEndExclusive)}`,
  )

  await wipe(sql, dayKey(rangeStart), dayKey(rangeEndExclusive))

  const regions = new Map<string, string>()
  for (const r of await sql<{ id: string; code: string }[]>`SELECT id::text, code FROM region`) {
    regions.set(r.code, r.id)
  }
  for (const code of ['apac', 'emea', 'north-america', 'demo']) {
    if (!regions.has(code)) throw new Error(`region '${code}' missing — run \`npm run db:seed\` first`)
  }
  const regionParents = new Map<string, { id: string; path: string }>()
  for (const r of await sql<{ code: string; id: string; path: string }[]>`
      SELECT rg.code, ou.id::text, ou.path::text AS path
        FROM org_unit ou JOIN region rg ON rg.id = ou.region_id
       WHERE ou.code = 'default' AND ou.parent_id IS NULL`) {
    regionParents.set(r.code, { id: r.id, path: r.path })
  }

  const ccUnits = new Map<string, { id: string; regionId: string; name: string }>()
  const ouRows: unknown[][] = []
  for (const cc of COST_CENTRES) {
    const parent = regionParents.get(cc.regionCode)
    if (!parent) throw new Error(`no default BU for region '${cc.regionCode}'`)
    const id = randomUUID()
    const label = cc.code.replace(/[^a-z0-9]/g, '_')
    ccUnits.set(cc.code, { id, regionId: regions.get(cc.regionCode)!, name: cc.name })
    ouRows.push([
      id, regions.get(cc.regionCode)!, parent.id, `${parent.path}.${label}`,
      cc.code, cc.name, 'practice', true, MARK,
    ])
  }
  const unplacedId = randomUUID()
  ouRows.push([
    unplacedId, regions.get('apac')!, null, 'fx_unplaced',
    'fx-unplaced', 'Unplaced', 'holding', false, MARK,
  ])
  await bulkInsert(
    sql, 'org_unit',
    ['id', 'region_id', 'parent_id', 'path', 'code', 'display_name', 'unit_type', 'is_cost_owning_unit', 'source'],
    ['uuid', 'uuid', 'uuid', 'ltree', 'text', 'text', 'text', 'boolean', 'text'],
    ouRows,
  )

  const demoUnits = await sql<{ id: string; code: string; region_id: string }[]>`
    SELECT ou.id::text, ou.code, ou.region_id::text AS region_id
      FROM org_unit ou JOIN region rg ON rg.id = ou.region_id
     WHERE rg.code = 'demo' AND ou.code IN ('delta', 'echo', 'foxtrot')`
  for (const u of demoUnits) {
    ccUnits.set(`demo-${u.code}`, { id: u.id, regionId: u.region_id, name: `DEMO · ${u.code}` })
  }

  const [ghEnterprise] = await sql<{ id: string }[]>`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode,
                                     billing, included_allowance_usd, flat_seat_price_usd)
    VALUES ('github', ${GH_ENTERPRISE_REF}, 'Fixture Enterprise', 'indicative', 'tracked', 20, ${COPILOT_SEAT_USD})
    RETURNING id::text`
  const ghEnterpriseId = ghEnterprise!.id

  const GH_ORG_CCS = ['apac-cto', 'apac-aiad', 'na-fieldeng', 'emea-cto', 'na-modernwork', null]
  const ghOrgs: { id: string; ccCode: string | null; couId: string | null; regionId: string | null }[] = []
  for (const [i, ccCode] of GH_ORG_CCS.entries()) {
    const cc = ccCode ? ccUnits.get(ccCode)! : null
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode, billing,
                                provider_enterprise_id, region_id, cost_owning_unit_id)
      VALUES ('github', ${`fx-org-${i}`}, ${ccCode ? `Fixture · ${ccCode}` : 'Fixture · unmapped org'},
              'indicative', 'tracked', ${ghEnterpriseId}::uuid,
              ${cc?.regionId ?? null}::uuid, ${cc?.id ?? null}::uuid)
      RETURNING id::text`
    ghOrgs.push({ id: row!.id, ccCode, couId: cc?.id ?? null, regionId: cc?.regionId ?? null })
  }

  const people = buildPopulation(regions, ccUnits, unplacedId)
  const existing = await sql<{ id: string; email: string; display_name: string | null; region_id: string; org_unit_id: string }[]>`
    SELECT id::text, email, display_name, region_id::text AS region_id, org_unit_id::text AS org_unit_id
      FROM teammate WHERE is_active AND source <> ${MARK} ORDER BY email`
  const couOf = await sql<{ org_unit_id: string; cost_owning_unit_id: string | null }[]>`
    SELECT org_unit_id::text, cost_owning_unit_id::text FROM v_org_unit_cost_owner`
  const couByOu = new Map(couOf.map((r) => [r.org_unit_id, r.cost_owning_unit_id]))

  const EXISTING_RANKS = [3, 11, 24, 41, 63, 88, 121, 152, 181]
  const merged: Person[] = [...people]
  for (const [i, e] of existing.entries()) {
    merged.push(
      makePerson({
        id: e.id,
        email: e.email,
        name: e.display_name ?? e.email,
        regionId: e.region_id,
        homeRegionId: e.region_id,
        orgUnitId: e.org_unit_id,
        couId: couByOu.get(e.org_unit_id) ?? null,
        unplaced: false,
        rank: EXISTING_RANKS[i] ?? 190 + i,
      }),
    )
  }
  merged.sort((a, b) => a.rank - b.rank)
  merged.forEach((p, i) => { p.rank = i + 1 })
  const rawW = merged.map((p) => 1 / (p.rank + 0.15))
  const sumW = rawW.reduce((a, b) => a + b, 0)
  merged.forEach((p, i) => { p.share = rawW[i]! / sumW })

  await writeFixtureTeammates(sql, people)

  const projectIds = new Map<string, { id: string; couId: string; regionId: string }>()
  const projRows: unknown[][] = []
  for (const p of PROJECTS) {
    const cc = ccUnits.get(p.cc)
    if (!cc) throw new Error(`project ${p.code} names unknown cost centre ${p.cc}`)
    const id = randomUUID()
    projectIds.set(p.code, { id, couId: cc.id, regionId: cc.regionId })
    projRows.push([
      id, p.code, createHash('sha256').update(p.code).digest('hex'), p.name, p.type,
      cc.regionId, cc.id, true, true, MARK,
    ])
  }
  await bulkInsert(
    sql, 'project',
    ['id', 'code', 'code_hash', 'display_name', 'type', 'region_id', 'cost_owning_unit_id', 'is_authorised', 'is_onboarded', 'source'],
    ['uuid', 'text', 'text', 'text', 'text', 'uuid', 'uuid', 'boolean', 'boolean', 'text'],
    projRows,
  )

  const projByCc = new Map<string, string[]>()
  for (const p of PROJECTS) {
    const arr = projByCc.get(p.cc) ?? []
    arr.push(projectIds.get(p.code)!.id)
    projByCc.set(p.cc, arr)
  }
  const ccCodeByUnitId = new Map([...ccUnits].map(([code, u]) => [u.id, code]))
  const assignRows: unknown[][] = []
  for (const p of merged) {
    const ccCode = p.couId ? ccCodeByUnitId.get(p.couId) : undefined
    const pool = (ccCode ? projByCc.get(ccCode) : undefined) ?? []
    if (pool.length === 0) continue
    const n = Math.min(pool.length, 1 + Math.floor(rnd() * 2.4))
    const chosen = new Set<string>()
    while (chosen.size < n) chosen.add(pick(pool))
    p.projectIds = [...chosen]
    for (const pid of p.projectIds) {
      assignRows.push([randomUUID(), pid, p.id, `[${dayKey(rangeStart)}T00:00:00+00,)`, 'member', MARK])
    }
  }
  await bulkInsert(
    sql, 'project_assignment',
    ['id', 'project_id', 'teammate_id', 'effective', 'role', 'source'],
    ['uuid', 'uuid', 'uuid', 'tstzrange', 'text', 'text'],
    assignRows,
  )

  const ownerRows: unknown[][] = []
  for (const [ccCode, unit] of ccUnits) {
    const member = merged.find((p) => p.couId === unit.id && !p.unplaced)
    if (!member) continue
    if (ccCode.startsWith('demo-')) continue
    ownerRows.push([randomUUID(), unit.id, member.id])
  }
  await bulkInsert(sql, 'cou_owner', ['id', 'org_unit_id', 'teammate_id'], ['uuid', 'uuid', 'uuid'], ownerRows)

  const orgWideExisting = await sql<{ id: string }[]>`
    SELECT id::text AS id FROM teammate
    WHERE role = 'platform-admin' AND source <> ${MARK}`
  for (const person of orgWideExisting) {
    for (const permission of ['operational', 'finance'] as const) {
      await sql`
        INSERT INTO report_access_grant (teammate_id, permission, granted_by)
        VALUES (${person.id}::uuid, ${permission}, NULL)
        ON CONFLICT (teammate_id, permission) WHERE revoked_at IS NULL DO NOTHING`
    }
  }

  const gen = generateSpend(merged, days, projectIds, ghOrgs, ghEnterpriseId)
  console.warn(
    `[fixture] generated: ${gen.attribution.length} attribution, ${gen.unaccounted.length} unaccounted, ` +
      `${gen.actualSpend.length} actual_spend, ${gen.recon.length} reconciliation`,
  )

  await bulkInsert(
    sql, 'instance_attestation',
    ['instance_id', 'principal_oid', 'principal_email', 'teammate_id', 'tool', 'session_token_hash',
     'ts_start', 'region_id', 'org_unit_id', 'cost_owning_unit_id', 'attestation_state', 'identity_state'],
    ['uuid', 'text', 'text', 'uuid', 'text', 'text', 'timestamptz', 'uuid', 'uuid', 'uuid', 'text', 'text'],
    gen.instances,
  )
  await bulkInsert(
    sql, 'attribution_record',
    ['id', 'instance_id', 'teammate_id', 'project_id', 'region_id', 'org_unit_id', 'cost_owning_unit_id',
     'tool', 'model', 'token_type', 'tokens', 'cost_usd', 'fidelity_tier', 'cost_basis', 'ts_event',
     'claude_session_id', 'activity', 'identity_state', 'billing_lane', 'source_run_id'],
    ['uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'text', 'text', 'text', 'bigint', 'numeric',
     'text', 'text', 'timestamptz', 'text', 'text', 'text', 'text', 'text'],
    gen.attribution,
  )
  await bulkInsert(
    sql, 'unaccounted_usage',
    ['id', 'teammate_id', 'region_id', 'org_unit_id', 'day', 'tool', 'cost_usd', 'tokens', 'project_id', 'activity', 'source'],
    ['uuid', 'uuid', 'uuid', 'uuid', 'date', 'text', 'numeric', 'bigint', 'uuid', 'text', 'text'],
    gen.unaccounted,
  )
  await bulkInsert(
    sql, 'actual_spend',
    ['id', 'teammate_id', 'date', 'tool', 'input_tokens', 'output_tokens', 'cost_usd', 'source',
     'raw_payload', 'chargeback_exempt', 'region_id', 'org_unit_id', 'cost_owning_unit_id',
     'dimension_source', 'provider_enterprise_id'],
    ['uuid', 'uuid', 'date', 'text', 'bigint', 'bigint', 'numeric', 'text', 'jsonb', 'boolean',
     'uuid', 'uuid', 'uuid', 'text', 'uuid'],
    gen.actualSpend,
  )
  await bulkInsert(
    sql, 'reconciliation_record',
    ['id', 'teammate_id', 'provider', 'enterprise_ref', 'period_date', 'category', 'scope',
     'region_id', 'org_unit_id', 'cost_owning_unit_id', 'actual_qty', 'actual_unit_type', 'actual_usd',
     'otel_attributed_usd', 'delta_usd', 'spend_class', 'indicative_reason', 'disposition', 'status',
     'raw', 'provider_org_id', 'provider_enterprise_id'],
    ['uuid', 'uuid', 'text', 'text', 'date', 'text', 'text', 'uuid', 'uuid', 'uuid', 'numeric', 'text',
     'numeric', 'numeric', 'numeric', 'text', 'text', 'text', 'text', 'jsonb', 'uuid', 'uuid'],
    gen.recon,
  )

  const allocRows = deriveAllocations(gen, projectIds, ccUnits, months, currentMonth)
  const [audit] = await sql<{ id: string }[]>`
    INSERT INTO audit_event (event_type, actor_system, subject_kind, payload)
    VALUES ('allocation-created', ${MARK}, 'project', ${JSON.stringify({ fixture: MARK })}::jsonb)
    RETURNING id::text`
  await bulkInsert(
    sql, 'allocation',
    ['id', 'scope_type', 'scope_id', 'budget_usd', 'effective', 'allocation_kind', 'audit_event_id', 'source'],
    ['uuid', 'text', 'uuid', 'numeric', 'tstzrange', 'text', 'uuid', 'text'],
    allocRows.map((a) => [
      randomUUID(), 'project', a.projectId, a.budgetUsd.toFixed(2),
      `[${a.month}-01T00:00:00+00,${a.nextMonth}-01T00:00:00+00)`, 'baseline', audit!.id, MARK,
    ]),
  )

  const poolRows = buildCopilotPoolBill(gen, ghOrgs, ghEnterpriseId, months)
  await bulkInsert(
    sql, 'copilot_pool_bill',
    ['id', 'month', 'provider_enterprise_id', 'provider_org_id', 'cost_owning_unit_id', 'seats',
     'license_net_usd', 'included_allowance_usd', 'usage_gross_usd', 'overage_net_usd',
     'unclassified_net_usd', 'raw_payload'],
    ['uuid', 'date', 'uuid', 'uuid', 'uuid', 'integer', 'numeric', 'numeric', 'numeric', 'numeric',
     'numeric', 'jsonb'],
    poolRows,
  )

  const startingAt = dayKey(rangeStart)
  const endingAt = dayKey(today)
  for (const source of [ANTHROPIC_SOURCE, GH_SOURCE]) {
    const res = await runProviderTransform(db, { startingAt, endingAt, source })
    console.warn(
      `[fixture] provider-transform ${source}: read ${res.sourceRowsRead}, ` +
        `upserted ${res.factRowsUpserted}, pruned ${res.factRowsPruned}`,
    )
  }

  if (gen.drift) {
    const rec = await reconcileUnaccountedUsage(db, {
      startDate: startingAt,
      endDate: endingAt,
      teammateId: gen.drift.teammateId,
    })
    console.warn(
      `[fixture] unaccounted-reconcile (drift persona ${gen.drift.teammateId.slice(0, 8)}): ` +
        `${rec.rowsUpserted} parents recomputed, $${rec.totalUnaccountedUsd.toFixed(2)} unaccounted`,
    )
  }

  await report(sql, dayKey(rangeStart), currentMonth, months, gen.drift)
  console.warn(`[fixture] done in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  await sql.end()
}

async function wipe(sql: Sql, from: string, toExclusive: string): Promise<void> {
  await sql`DELETE FROM provider_usage_fact WHERE source IN (${ANTHROPIC_SOURCE}, ${GH_SOURCE})`
  await sql`DELETE FROM attribution_record
             WHERE (ts_event >= ${from}::date AND ts_event < ${toExclusive}::date)
                OR teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})
                OR project_id IN (SELECT id FROM project WHERE source = ${MARK})
                OR instance_id IN (SELECT instance_id FROM instance_attestation
                                    WHERE principal_oid = ${MARK}
                                       OR teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK}))`
  await sql`DELETE FROM unaccounted_usage
             WHERE (day >= ${from}::date AND day < ${toExclusive}::date)
                OR source = ${MARK}
                OR teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})
                OR project_id IN (SELECT id FROM project WHERE source = ${MARK})`
  await sql`DELETE FROM actual_spend
             WHERE (date >= ${from}::date AND date < ${toExclusive}::date)
                OR source = ${ANTHROPIC_SOURCE}
                OR teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})`
  await sql`DELETE FROM reconciliation_record
             WHERE (period_date >= ${from}::date AND period_date < ${toExclusive}::date)
                OR enterprise_ref = ${GH_ENTERPRISE_REF}
                OR teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})
                OR project_id IN (SELECT id FROM project WHERE source = ${MARK})`
  await sql`DELETE FROM copilot_pool_bill
             WHERE month >= date_trunc('month', ${from}::date)::date AND month < ${toExclusive}::date`
  await sql`DELETE FROM spend_session_daily
             WHERE (period_start >= ${from}::date AND period_start < ${toExclusive}::date)
                OR teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})
                OR project_id IN (SELECT id FROM project WHERE source = ${MARK})`
  await sql`DELETE FROM spend_rollup_daily
             WHERE (period_start >= ${from}::date AND period_start < ${toExclusive}::date)
                OR teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})
                OR project_id IN (SELECT id FROM project WHERE source = ${MARK})`

  await sql`DELETE FROM instance_attestation_health
             WHERE instance_id IN (SELECT instance_id FROM instance_attestation WHERE principal_oid = ${MARK})`
  await sql`DELETE FROM instance_attestation WHERE principal_oid = ${MARK}`

  await sql`DELETE FROM allocation
             WHERE effective && tstzrange(${from}::timestamptz, ${toExclusive}::timestamptz, '[)')`
  await sql`DELETE FROM session_assignment WHERE source = ${MARK}`
  await sql`DELETE FROM project_assignment WHERE source = ${MARK}`
  await sql`DELETE FROM repo_project_map WHERE project_id IN (SELECT id FROM project WHERE source = ${MARK})`
  await sql`DELETE FROM project WHERE source = ${MARK}`
  await sql`DELETE FROM cou_owner WHERE teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})
               OR org_unit_id IN (SELECT id FROM org_unit WHERE source = ${MARK})`
  await sql`DELETE FROM teammate_identity_map WHERE teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})`
  await sql`DELETE FROM instance_attestation
             WHERE teammate_id IN (SELECT id FROM teammate WHERE source = ${MARK})`
  await sql`DELETE FROM teammate WHERE source = ${MARK}`
  // why(invariant): provider identities are deleted before the units they map to; provider_org.cost_owning_unit_id FKs org_unit with no cascade
  await sql`DELETE FROM provider_org WHERE external_org_id LIKE 'fx-org-%' AND provider = 'github'`
  await sql`DELETE FROM provider_enterprise WHERE external_id = ${GH_ENTERPRISE_REF}`
  await sql`DELETE FROM org_unit WHERE source = ${MARK}`
}

function makePerson(base: {
  id: string
  email: string
  name: string
  regionId: string | null
  homeRegionId: string
  orgUnitId: string
  couId: string | null
  unplaced: boolean
  rank: number
}): Person {
  const heavy = Math.exp(-base.rank / 55)
  const frontier = 0.3 + 0.38 * heavy + between(-0.05, 0.05)
  const economy = 0.28 - 0.16 * heavy + between(-0.04, 0.04)
  const mid = Math.max(0.05, 1 - frontier - economy)
  return {
    ...base,
    share: 0,
    activeP: Math.min(0.93, 0.22 + 0.68 * heavy),
    emitter: false,
    selfBilled: false,
    exempt: false,
    otelShare: between(0.55, 0.92),
    taggingRate: between(0.5, 0.96),
    tierMix: { frontier, mid, economy },
    projectIds: [],
    usesChat: rnd() < 0.4,
    usesOffice: rnd() < 0.1,
    usesCopilot: rnd() < 0.48,
    usesCopilotAgent: rnd() < 0.2,
    ghOrg: Math.floor(rnd() * 6),
  }
}

function buildPopulation(
  regions: ReadonlyMap<string, string>,
  ccUnits: ReadonlyMap<string, { id: string; regionId: string; name: string }>,
  unplacedId: string,
): Person[] {
  const out: Person[] = []
  let n = 0
  const mkName = (): { name: string; slug: string } => {
    const g = pick(GIVEN)
    const f = pick(FAMILY)
    n += 1
    return { name: `${g} ${f}`, slug: `${g}.${f}`.toLowerCase().replace(/[^a-z.]/g, '') + `${n}` }
  }
  const add = (
    orgUnitId: string,
    couId: string | null,
    regionId: string | null,
    homeRegionId: string,
    unplaced: boolean,
    exempt: boolean,
  ): void => {
    const { name, slug } = mkName()
    const id = randomUUID()
    const p = makePerson({
      id,
      email: `fx.${slug}@example.com`,
      name,
      regionId,
      homeRegionId,
      orgUnitId,
      couId,
      unplaced,
      rank: 0,
    })
    p.exempt = exempt
    out.push(p)
  }

  for (const cc of COST_CENTRES) {
    const unit = ccUnits.get(cc.code)!
    for (let i = 0; i < cc.headcount; i += 1) {
      add(unit.id, unit.id, unit.regionId, unit.regionId, false, cc.exempt === true)
    }
  }
  for (const code of ['demo-delta', 'demo-echo', 'demo-foxtrot']) {
    const unit = ccUnits.get(code)
    if (!unit) continue
    for (let i = 0; i < Math.ceil(DEMO_HEADCOUNT / 3); i += 1) {
      add(unit.id, unit.id, unit.regionId, unit.regionId, false, false)
    }
  }
  const unplacedHome = regions.get('apac')!
  for (let i = 0; i < UNPLACED_HEADCOUNT; i += 1) add(unplacedId, null, null, unplacedHome, true, false)

  const scored = out.map((p) => ({ p, s: Math.pow(rnd(), 2.6) }))
  scored.sort((a, b) => b.s - a.s)
  scored.forEach((x, i) => { x.p.rank = i + 1 })

  for (const p of out) {
    p.emitter = !p.unplaced && (p.rank <= 24 || (p.rank <= 130 && p.rank % 13 === 0))
  }
  for (const p of out) p.selfBilled = p.rank % 14 === 5 && p.rank > 20
  return out
}

async function writeFixtureTeammates(sql: Sql, people: Person[]): Promise<void> {
  await bulkInsert(
    sql, 'teammate',
    ['id', 'entra_oid', 'email', 'display_name', 'region_id', 'org_unit_id', 'role', 'is_active', 'source', 'joined_at'],
    ['uuid', 'text', 'text', 'text', 'uuid', 'uuid', 'text', 'boolean', 'text', 'timestamptz'],
    people.map((p) => [
      p.id, `fixture-oid-${p.id}`, p.email, p.name,
      p.homeRegionId,
      p.orgUnitId, 'developer', true, MARK, new Date(Date.now() - 400 * 86400_000).toISOString(),
    ]),
  )
}

interface Generated {
  instances: unknown[][]
  attribution: unknown[][]
  unaccounted: unknown[][]
  actualSpend: unknown[][]
  recon: unknown[][]
  projectMonth: Map<string, Map<string, number>>
  ccMonth: Map<string, Map<string, number>>
  ghOrgMonth: Map<number, Map<string, number>>
  ghOrgSeats: Map<number, Set<string>>
  drift: { teammateId: string; day: string } | null
}

function generateSpend(
  people: Person[],
  days: Date[],
  projectIds: Map<string, { id: string; couId: string; regionId: string }>,
  ghOrgs: { id: string; couId: string | null; regionId: string | null }[],
  ghEnterpriseId: string,
): Generated {
  const g: Generated = {
    instances: [], attribution: [], unaccounted: [], actualSpend: [], recon: [],
    projectMonth: new Map(), ccMonth: new Map(), ghOrgMonth: new Map(), ghOrgSeats: new Map(),
    drift: null,
  }
  const projectCouOf = new Map<string, string>()
  for (const { id, couId } of projectIds.values()) projectCouOf.set(id, couId)

  const driftPersona = people.find((p) => p.emitter && !p.selfBilled && !p.unplaced && p.couId !== null) ?? null
  const driftDayIso = days.length >= 9 ? dayKey(days[days.length - 8]!) : null
  if (driftPersona && driftDayIso) g.drift = { teammateId: driftPersona.id, day: driftDayIso }

  const instanceOf = new Map<string, string>()
  for (const p of people) {
    if (!p.emitter) continue
    const iid = randomUUID()
    instanceOf.set(p.id, iid)
    g.instances.push([
      iid, MARK, p.email, p.id, 'claude-code', `fx-${iid}`,
      days[0]!.toISOString(), p.regionId, p.orgUnitId, p.couId, 'unassigned', 'confirmed',
    ])
  }

  const bump = (m: Map<string, Map<string, number>>, k: string, mk: string, v: number): void => {
    const inner = m.get(k) ?? new Map<string, number>()
    inner.set(mk, (inner.get(mk) ?? 0) + v)
    m.set(k, inner)
  }
  const bumpNum = (m: Map<number, Map<string, number>>, k: number, mk: string, v: number): void => {
    const inner = m.get(k) ?? new Map<string, number>()
    inner.set(mk, (inner.get(mk) ?? 0) + v)
    m.set(k, inner)
  }

  for (const [di, day] of days.entries()) {
    const iso = dayKey(day)
    const mk = monthKey(iso)
    const ramp = RAMP_START + (RAMP_END - RAMP_START) * (di / Math.max(1, days.length - 1))
    const wd = WEEKDAY_FACTOR[day.getUTCDay()]!
    const companyDay = DAILY_TARGET_USD * ramp * wd

    for (const p of people) {
      if (g.drift && p.id === g.drift.teammateId && iso === g.drift.day) {
        const iid = instanceOf.get(p.id)!
        const session = randomUUID()
        for (const d of DRIFT_SPLIT) {
          const spec = MODELS.find((m) => m.name === d.model)!
          g.attribution.push([
            randomUUID(), iid, p.id, null,
            // why(invariant): cost_owning_unit_id is NULL when project_id is NULL; it follows the tagged project, never the person
            p.regionId, p.orgUnitId, null,
            'claude-code', d.model, 'output',
            Math.max(1, Math.round((d.otelUsd / spec.usdPerMtok) * 1_000_000)),
            d.otelUsd.toFixed(6),
            'tier-1', 'measured', `${iso}T10:12:00.000Z`,
            session, 'research', 'confirmed', 'provider-billed', MARK,
          ])
        }
        g.actualSpend.push(anthropicSpendRow(
          p, iso, 'claude-code', 'claude_code',
          new Map(DRIFT_SPLIT.map((d) => [d.model, d.apiUsd] as [string, number])),
          p.regionId, p.orgUnitId, p.couId,
        ))
        const apiUsd = DRIFT_SPLIT.reduce((a, d) => a + d.apiUsd, 0)
        const otelUsd = DRIFT_SPLIT.reduce((a, d) => a + d.otelUsd, 0)
        const tok = (usd: number, rate: number): number => Math.max(1, Math.round((usd / rate) * 1_000_000))
        const gapTokens = DRIFT_SPLIT.reduce((a, d) => {
          const rate = MODELS.find((m) => m.name === d.model)!.usdPerMtok
          return a + tok(d.apiUsd, rate) - tok(d.otelUsd, rate)
        }, 0)
        g.unaccounted.push([
          randomUUID(), p.id, p.regionId, p.orgUnitId, iso, 'claude-code',
          (apiUsd - otelUsd).toFixed(6), Math.max(0, gapTokens), null, null, MARK,
        ])
        continue
      }

      if (rnd() > p.activeP * (0.35 + 0.65 * wd)) continue

      const codeUsd = round2(
        (companyDay * p.share) / Math.max(0.05, p.activeP) * between(0.55, 1.65),
      )
      if (codeUsd < 0.5) continue

      const split = splitByTier(codeUsd, p.tierMix)
      const rid = p.unplaced ? null : p.regionId
      const oid = p.unplaced ? null : p.orgUnitId
      const cid = p.unplaced ? null : p.couId

      let otelUsd = 0
      if (p.emitter) {
        otelUsd = round2(codeUsd * p.otelShare)
        const iid = instanceOf.get(p.id)!
        const session = randomUUID()
        const tagged = p.projectIds.length > 0 && rnd() < 0.86
        const projectId = tagged ? pick(p.projectIds) : null
        const otelSplit = splitByTier(otelUsd, p.tierMix)
        for (const [model, usd] of otelSplit) {
          if (usd < 0.01) continue
          const spec = MODELS.find((m) => m.name === model)!
          g.attribution.push([
            randomUUID(), iid, p.id, projectId,
            p.regionId, p.orgUnitId, projectId ? (projectCouOf.get(projectId) ?? null) : null,
            'claude-code', model, 'output',
            Math.max(1, Math.round((usd / spec.usdPerMtok) * 1_000_000)),
            usd.toFixed(6),
            'tier-1', 'measured', `${iso}T${String(9 + (di % 8)).padStart(2, '0')}:12:00.000Z`,
            session, projectId ? null : pick(['research', 'documentation', 'refactor']),
            'confirmed', p.selfBilled ? 'self-billed' : 'provider-billed', MARK,
          ])
          if (projectId) bump(g.projectMonth, projectId, mk, usd)
        }
        const arm1Cou = projectId ? (projectCouOf.get(projectId) ?? null) : null
        if (arm1Cou) bump(g.ccMonth, arm1Cou, mk, otelUsd)
      }

      const gapUsd = round2(codeUsd - otelUsd)
      if (gapUsd > 0.01) {
        const tagged = p.projectIds.length > 0 && rnd() < p.taggingRate
        const projectId = tagged ? pick(p.projectIds) : null
        const gapTokens = [...splitByTier(gapUsd, p.tierMix)].reduce(
          (a, [model, usd]) => a + (usd / MODELS.find((m) => m.name === model)!.usdPerMtok) * 1_000_000,
          0,
        )
        g.unaccounted.push([
          randomUUID(), p.id, rid, oid, iso, 'claude-code', gapUsd.toFixed(6),
          Math.round(gapTokens), projectId, null, MARK,
        ])
        if (projectId) bump(g.projectMonth, projectId, mk, gapUsd)
      }

      if (!p.selfBilled) {
        g.actualSpend.push(
          anthropicSpendRow(p, iso, 'claude-code', 'claude_code', split, rid, oid, cid),
        )
      }

      if (p.usesChat && rnd() < 0.55) {
        const chatUsd = round2(codeUsd * between(0.08, 0.42) + between(0.4, 3))
        g.actualSpend.push(
          anthropicSpendRow(p, iso, 'claude-ai', 'chat', new Map([[pick(MODELS).name, chatUsd]]), rid, oid, cid),
        )
        if (p.couId) bump(g.ccMonth, p.couId, mk, chatUsd)
      }
      if (p.usesOffice && rnd() < 0.3) {
        const offUsd = round2(between(0.3, 4.5))
        g.actualSpend.push(
          anthropicSpendRow(p, iso, 'claude-office', 'office_agent', new Map([[pick(MODELS).name, offUsd]]), rid, oid, cid),
        )
        if (p.couId) bump(g.ccMonth, p.couId, mk, offUsd)
      }

      if (p.usesCopilot && rnd() < 0.62) {
        const credits = Math.round(between(4, 120) * (0.4 + 1.6 * Math.exp(-p.rank / 70)))
        const usd = round2(credits * AIC_USD_RATE)
        if (usd > 0.02) {
          const org = ghOrgs[p.ghOrg]!
          const seats = g.ghOrgSeats.get(p.ghOrg) ?? new Set<string>()
          seats.add(p.id)
          g.ghOrgSeats.set(p.ghOrg, seats)
          bumpNum(g.ghOrgMonth, p.ghOrg, mk, usd)

          const otelCli = p.emitter ? round2(usd * between(0.3, 0.7)) : 0
          g.recon.push([
            randomUUID(), p.id, 'github', GH_ENTERPRISE_REF, iso, 'copilot_interactive', 'teammate',
            rid, oid, cid, credits, 'ai-credits', usd.toFixed(6), otelCli.toFixed(6),
            (usd - otelCli).toFixed(6), 'indicative', 'copilot-pre-billing', 'untagged', 'applied',
            JSON.stringify(copilotRecord(p, iso, credits)), org.id, ghEnterpriseId,
          ])
          const gap = round2(usd - otelCli)
          if (gap > 0.01) {
            g.unaccounted.push([
              randomUUID(), p.id, rid, oid, iso, 'copilot-cli', gap.toFixed(6), 0,
              p.projectIds.length > 0 && rnd() < p.taggingRate * 0.6 ? pick(p.projectIds) : null,
              null, MARK,
            ])
          }
        }
      }
      if (p.usesCopilotAgent && rnd() < 0.35) {
        const credits = Math.round(between(3, 60))
        const usd = round2(credits * AIC_USD_RATE)
        if (usd > 0.02) {
          const org = ghOrgs[p.ghOrg]!
          bumpNum(g.ghOrgMonth, p.ghOrg, mk, usd)
          g.recon.push([
            randomUUID(), p.id, 'github', GH_ENTERPRISE_REF, iso, 'copilot_coding_agent', 'teammate',
            rid, oid, cid, credits, 'ai-credits', usd.toFixed(6), '0', usd.toFixed(6),
            'indicative', 'copilot-pre-billing', 'ingest_only', 'applied',
            JSON.stringify(copilotRecord(p, iso, credits)), org.id, ghEnterpriseId,
          ])
          if (p.couId) bump(g.ccMonth, p.couId, mk, usd)
        }
      }
    }
  }
  return g
}

function splitByTier(usd: number, mix: Record<TierKey, number>): Map<string, number> {
  const total = mix.frontier + mix.mid + mix.economy
  const out = new Map<string, number>()
  const put = (model: string, v: number): void => {
    if (v < 0.005) return
    out.set(model, round2((out.get(model) ?? 0) + v))
  }
  put(pick(FRONTIER).name, (usd * mix.frontier) / total)
  put(pick(MID).name, (usd * mix.mid) / total)
  put(pick(ECONOMY).name, (usd * mix.economy) / total)
  return out
}

function anthropicSpendRow(
  p: Person,
  iso: string,
  tool: string,
  product: string,
  split: Map<string, number>,
  regionId: string | null,
  orgUnitId: string | null,
  couId: string | null,
): unknown[] {
  const usage: unknown[] = []
  const cost: unknown[] = []
  let inTok = 0
  let outTok = 0
  let totalUsd = 0
  for (const [model, usd] of split) {
    totalUsd += usd
    const frontier = MODELS.find((m) => m.name === model)?.tier === 'frontier'
    const contextWindow = rnd() < (frontier ? 0.34 : 0.09) ? '200k+' : '0-200k'
    cost.push({
      product,
      model,
      context_window: contextWindow,
      actor: { email: p.email, deleted: false },
      amount: Math.round(usd * 100).toString(),
      cost_type: 'tokens',
      currency: 'USD',
    })
    const spec = MODELS.find((m) => m.name === model)!
    const tok = Math.max(1, Math.round((usd / spec.usdPerMtok) * 1_000_000))
    const out = Math.round(tok * 0.34)
    const uncached = tok - out
    inTok += uncached
    outTok += out
    usage.push({
      product,
      model,
      context_window: contextWindow,
      actor: { email: p.email, deleted: false },
      uncached_input_tokens: uncached,
      output_tokens: out,
      cache_read_input_tokens: Math.round(tok * 1.9),
      cache_creation: {
        ephemeral_5m_input_tokens: Math.round(tok * 0.22),
        ephemeral_1h_input_tokens: Math.round(tok * 0.04),
      },
      requests: Math.max(1, Math.round(tok / 24_000)),
    })
  }
  return [
    randomUUID(), p.id, iso, tool, inTok, outTok, totalUsd.toFixed(6), ANTHROPIC_SOURCE,
    JSON.stringify({ day: iso, usage, cost }), p.exempt, regionId, orgUnitId, couId,
    'ingest-snapshot', null,
  ]
}

function copilotRecord(p: Person, iso: string, credits: number): unknown {
  const models = COPILOT_MODELS.filter(() => rnd() < 0.55)
  if (models.length === 0) models.push(COPILOT_MODELS[0]!)
  return {
    login: `fx-${p.email.split('@')[0]}`,
    periodDate: iso,
    credits,
    record: {
      ai_credits_used: credits,
      totals_by_model_feature: models.map((m) => ({
        model: m,
        feature: 'chat',
        user_initiated_interaction_count: Math.max(1, Math.round(credits * between(0.3, 1.4))),
      })),
      ...(rnd() < 0.24
        ? {
            totals_by_cli: {
              token_usage: {
                prompt_tokens_sum: Math.round(credits * between(900, 4200)),
                output_tokens_sum: Math.round(credits * between(120, 700)),
              },
            },
          }
        : {}),
    },
  }
}

function deriveAllocations(
  gen: Generated,
  projectIds: Map<string, { id: string; couId: string; regionId: string }>,
  ccUnits: Map<string, { id: string; regionId: string; name: string }>,
  months: string[],
  currentMonth: string,
): { projectId: string; month: string; nextMonth: string; budgetUsd: number }[] {
  const nextMonthOf = (mk: string): string => {
    const [y, m] = mk.split('-').map(Number) as [number, number]
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
  }
  const out: { projectId: string; month: string; nextMonth: string; budgetUsd: number }[] = []
  const budgeted = new Set<string>()

  for (const cc of COST_CENTRES) {
    if (cc.ccTarget === null) continue
    const unit = ccUnits.get(cc.code)!
    const specs = PROJECTS.filter((p) => p.cc === cc.code && p.projTarget !== null)
    if (specs.length === 0) continue

    const rawNow = specs.reduce((a, s) => {
      const pid = projectIds.get(s.code)!.id
      const burn = gen.projectMonth.get(pid)?.get(currentMonth) ?? 0
      return a + burn / s.projTarget!
    }, 0)
    const ccBurnNow = gen.ccMonth.get(unit.id)?.get(currentMonth) ?? 0
    const wantNow = ccBurnNow / cc.ccTarget
    const k = rawNow > 0 && wantNow > 0 ? wantNow / rawNow : 1

    for (const mk of months) {
      for (const s of specs) {
        const pid = projectIds.get(s.code)!.id
        const burn = gen.projectMonth.get(pid)?.get(mk) ?? 0
        const budget = (burn / s.projTarget!) * k
        out.push({ projectId: pid, month: mk, nextMonth: nextMonthOf(mk), budgetUsd: Math.max(50, round2(budget)) })
        budgeted.add(s.code)
      }
    }
  }

  for (const s of PROJECTS) {
    if (s.projTarget === null || budgeted.has(s.code)) continue
    const ref = projectIds.get(s.code)
    if (!ref) continue
    for (const mk of months) {
      const burn = gen.projectMonth.get(ref.id)?.get(mk) ?? 0
      out.push({
        projectId: ref.id,
        month: mk,
        nextMonth: nextMonthOf(mk),
        budgetUsd: Math.max(50, round2(burn / s.projTarget)),
      })
    }
  }
  return out
}

function buildCopilotPoolBill(
  gen: Generated,
  ghOrgs: { id: string; couId: string | null; regionId: string | null }[],
  ghEnterpriseId: string,
  months: string[],
): unknown[][] {
  const rows: unknown[][] = []
  for (const mk of months) {
    for (const [i, org] of ghOrgs.entries()) {
      const gross = round2(gen.ghOrgMonth.get(i)?.get(mk) ?? 0)
      const seats = gen.ghOrgSeats.get(i)?.size ?? 0
      if (seats === 0 && gross === 0) continue
      const license = round2(seats * COPILOT_SEAT_USD)
      const included = round2(seats * 20)
      const overage = round2(Math.max(0, gross - included))
      const unclassified = round2(gross * 0.021)
      rows.push([
        randomUUID(), `${mk}-01`, ghEnterpriseId, org.id, org.couId, seats,
        license.toFixed(2), included.toFixed(2), gross.toFixed(2), overage.toFixed(2),
        unclassified.toFixed(2),
        JSON.stringify({ fixture: true, month: mk, gross_credits_usd: gross }),
      ])
    }
  }
  return rows
}

async function report(
  sql: Sql,
  from: string,
  currentMonth: string,
  months: string[],
  drift: { teammateId: string; day: string } | null,
): Promise<void> {
  const monthStart = `${currentMonth}-01`
  const prevMonth = months[months.length - 2] ?? months[0]!

  const [scale] = await sql<{ people: string; regions: string; ccs: string; projects: string; ar: string; uu: string; as: string; rr: string; puf: string }[]>`
    SELECT (SELECT count(*) FROM teammate WHERE is_active)::text AS people,
           (SELECT count(*) FROM region)::text AS regions,
           (SELECT count(*) FROM org_unit WHERE is_cost_owning_unit AND retired_at IS NULL)::text AS ccs,
           (SELECT count(*) FROM project WHERE retired_at IS NULL)::text AS projects,
           (SELECT count(*) FROM attribution_record)::text AS ar,
           (SELECT count(*) FROM unaccounted_usage)::text AS uu,
           (SELECT count(*) FROM actual_spend)::text AS as,
           (SELECT count(*) FROM reconciliation_record)::text AS rr,
           (SELECT count(*) FROM provider_usage_fact)::text AS puf`
  console.warn(
    `\n[fixture] SCALE  people=${scale!.people} regions=${scale!.regions} cost-centres=${scale!.ccs} ` +
      `projects=${scale!.projects}\n` +
      `                rows  attribution=${scale!.ar} unaccounted=${scale!.uu} actual_spend=${scale!.as} ` +
      `reconciliation=${scale!.rr} provider_usage_fact=${scale!.puf}`,
  )

  const checks: { name: string; ok: boolean; detail: string }[] = []
  const near = (a: number, b: number, eps = 0.02): boolean => Math.abs(a - b) <= eps

  for (const [label, start, end] of [
    ['current month', monthStart, `${nextMonth(currentMonth)}-01`],
    ['previous month', `${prevMonth}-01`, `${nextMonth(prevMonth!)}-01`],
  ] as const) {
    const [c] = await sql<{ total: string; b: string; t: string; u: string; x: string }[]>`
      WITH bp AS (
        SELECT DISTINCT al.scope_id AS project_id FROM allocation al
         WHERE al.scope_type = 'project' AND al.allocation_kind IN ('baseline','top-up')
           AND al.budget_usd > 0
           AND al.effective && tstzrange(${start}::timestamptz, ${end}::timestamptz, '[)'))
      SELECT COALESCE(SUM(u.cost_usd),0)::text AS total,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE u.project_id IS NOT NULL AND bp.project_id IS NOT NULL),0)::text AS b,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE u.project_id IS NOT NULL AND bp.project_id IS NULL),0)::text AS t,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE u.project_id IS NULL AND u.usage_provenance <> 'provider-usage'),0)::text AS u,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE u.project_id IS NULL AND u.usage_provenance = 'provider-usage'),0)::text AS x
        FROM v_resolved_usage u LEFT JOIN bp ON bp.project_id = u.project_id
       WHERE u.ts_event >= ${start}::timestamptz AND u.ts_event < ${end}::timestamptz`
    const total = Number(c!.total)
    const parts = Number(c!.b) + Number(c!.t) + Number(c!.u) + Number(c!.x)
    const pc = (v: string): string => (total > 0 ? `${((Number(v) / total) * 100).toFixed(1)}%` : 'n/a')
    checks.push({
      name: `coverage segments foot (${label})`,
      ok: near(total, parts) && total > 0,
      detail: `total $${total.toFixed(2)} · budgeted ${pc(c!.b)} · tagged-no-budget ${pc(c!.t)} · ` +
        `untagged ${pc(c!.u)} · untaggable ${pc(c!.x)}`,
    })
  }

  const [reg] = await sql<{ total: string; rows: string; n: string }[]>`
    SELECT COALESCE(SUM(cost_usd),0)::text AS total,
           (SELECT COALESCE(SUM(s),0)::text FROM (
              SELECT SUM(cost_usd) AS s FROM v_resolved_usage
               WHERE ts_event >= ${monthStart}::timestamptz GROUP BY region_id) q) AS rows,
           (SELECT count(DISTINCT COALESCE(region_id::text,'null'))::text FROM v_resolved_usage
             WHERE ts_event >= ${monthStart}::timestamptz) AS n
      FROM v_resolved_usage WHERE ts_event >= ${monthStart}::timestamptz`
  checks.push({
    name: 'region rows sum to attributed usage',
    ok: near(Number(reg!.total), Number(reg!.rows)),
    detail: `$${Number(reg!.total).toFixed(2)} across ${reg!.n} region buckets (incl. NULL = Unassigned)`,
  })

  for (const mk of months) {
    const [f] = await sql<{ cb: string; bill: string }[]>`
      SELECT (SELECT COALESCE(SUM(charge_usd),0) FROM v_finance_chargeback_month
               WHERE period_month = ${`${mk}-01`}::date)::text AS cb,
             (SELECT COALESCE(SUM(bill_usd),0) FROM v_finance_bill_totals_month
               WHERE period_month = ${`${mk}-01`}::date)::text AS bill`
    checks.push({
      name: `Σ chargeback = Σ bill (${mk})`,
      ok: near(Number(f!.cb), Number(f!.bill), 0.05),
      detail: `chargeback $${Number(f!.cb).toFixed(2)} vs bill $${Number(f!.bill).toFixed(2)}`,
    })
  }

  const [cons] = await sql<{ fact: string; spend: string }[]>`
    SELECT (SELECT COALESCE(SUM(cost_usd),0) FROM provider_usage_fact
             WHERE provider = 'anthropic' AND source = ${ANTHROPIC_SOURCE})::text AS fact,
           (SELECT COALESCE(SUM(cost_usd),0) FROM actual_spend WHERE source = ${ANTHROPIC_SOURCE})::text AS spend`
  checks.push({
    name: 'provider_usage_fact conserves against actual_spend',
    ok: near(Number(cons!.fact), Number(cons!.spend), 0.05),
    detail: `facts $${Number(cons!.fact).toFixed(2)} vs actual_spend $${Number(cons!.spend).toFixed(2)}`,
  })

  const bands = await sql<{ provider: string; models: string; spend: string; tokens: string; reqs: string }[]>`
    SELECT provider, count(DISTINCT model)::text AS models,
           COALESCE(SUM(cost_usd),0)::text AS spend,
           COALESCE(SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)),0)::text AS tokens,
           COALESCE(SUM(requests),0)::text AS reqs
      FROM provider_usage_fact GROUP BY provider ORDER BY provider`
  checks.push({
    name: 'provider_usage_fact carries both providers',
    ok: bands.length === 2,
    detail: bands
      .map((b) => `${b.provider}: ${b.models} models, $${Number(b.spend).toFixed(2)}, ${b.tokens} tok, ${b.reqs} req`)
      .join(' | '),
  })

  const conc = await sql<{ cost: string }[]>`
    SELECT COALESCE(SUM(cost_usd),0)::text AS cost FROM v_resolved_usage
     WHERE ts_event >= ${`${prevMonth}-01`}::timestamptz AND ts_event < ${`${nextMonth(prevMonth!)}-01`}::timestamptz
     GROUP BY teammate_id HAVING COALESCE(SUM(cost_usd),0) > 0 ORDER BY SUM(cost_usd) DESC`
  const vals = conc.map((r) => Number(r.cost))
  const tot = vals.reduce((a, b) => a + b, 0)
  const topShare = (p: number): number =>
    vals.slice(0, Math.max(1, Math.round(vals.length * p))).reduce((a, b) => a + b, 0) / tot
  checks.push({
    name: 'concentration is skewed',
    ok: vals.length >= 30 && topShare(0.1) > 0.45,
    detail: `${vals.length} people (${prevMonth}) · top 1% ${(topShare(0.01) * 100).toFixed(0)}% · ` +
      `top 5% ${(topShare(0.05) * 100).toFixed(0)}% · top 10% ${(topShare(0.1) * 100).toFixed(0)}%`,
  })

  const rag = await sql<{ name: string; burn: string; alloc: string }[]>`
    SELECT ou.display_name AS name,
           COALESCE((SELECT SUM(u.cost_usd) FROM v_resolved_usage u
                      WHERE u.cost_owning_unit_id = ou.id
                        AND u.ts_event >= ${monthStart}::timestamptz),0)::text AS burn,
           COALESCE((SELECT SUM(a.budget_usd) FROM project p
                       JOIN allocation a ON a.scope_type='project' AND a.scope_id=p.id
                        AND a.allocation_kind IN ('baseline','top-up') AND a.effective @> now()
                      WHERE p.cost_owning_unit_id = ou.id),0)::text AS alloc
      FROM org_unit ou WHERE ou.source = ${MARK} AND ou.is_cost_owning_unit ORDER BY 1`
  const states = rag.map((r) => {
    const a = Number(r.alloc)
    return costCentreBudgetState(a > 0 ? Number(r.burn) / a : null)
  })
  checks.push({
    name: 'cost-centre RAG spans every state',
    ok: (['over', 'warn', 'ok', 'none'] as const).every((s) => states.includes(s)),
    detail: `${states.filter((s) => s === 'over').length} over · ${states.filter((s) => s === 'warn').length} warn · ` +
      `${states.filter((s) => s === 'ok').length} ok · ${states.filter((s) => s === 'none').length} none`,
  })

  const [dayspan] = await sql<{ n: string }[]>`
    SELECT count(DISTINCT (ts_event AT TIME ZONE 'UTC')::date)::text AS n
      FROM v_resolved_usage WHERE ts_event >= ${from}::timestamptz`
  checks.push({
    name: '60+ days of daily data',
    ok: Number(dayspan!.n) >= 60,
    detail: `${dayspan!.n} distinct days with usage`,
  })

  const [fam] = await sql<{ parents: string; broken: string }[]>`
    SELECT count(*)::text AS parents,
           count(*) FILTER (WHERE child_usd <> cost_usd OR child_tok <> tokens)::text AS broken
      FROM (
        SELECT u.id, u.cost_usd, u.tokens,
               SUM(m.cost_usd) AS child_usd, SUM(m.tokens) AS child_tok
          FROM unaccounted_usage u
          JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = u.id
         GROUP BY u.id
      ) q`
  checks.push({
    name: 'model children foot to their parents exactly',
    ok: Number(fam!.parents) > 0 && Number(fam!.broken) === 0,
    detail: `${fam!.parents} parents carry children · ${fam!.broken} do not foot`,
  })

  if (drift) {
    let remaining = DRIFT_SPLIT.reduce((a, d) => a + d.apiUsd - d.otelUsd, 0)
    const expected = DRIFT_SPLIT
      .map((d) => ({ model: d.model, f: Math.max(0, d.apiUsd - d.otelUsd) }))
      .sort((a, b) => b.f - a.f || a.model.localeCompare(b.model))
      .map((x) => {
        const take = Math.min(x.f, Math.max(0, remaining))
        remaining -= take
        return { model: x.model, usd: take }
      })
      .filter((x) => x.usd > 0)
    const got = await sql<{ model: string; cost: string }[]>`
      SELECT m.model, m.cost_usd::text AS cost
        FROM unaccounted_usage u
        JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = u.id
       WHERE u.teammate_id = ${drift.teammateId}::uuid AND u.day = ${drift.day}::date
         AND u.tool = 'claude-code'
       ORDER BY m.cost_usd DESC, m.model`
    const matches =
      got.length === expected.length &&
      expected.every((e, i) => got[i]!.model === e.model && Number(got[i]!.cost) === e.usd)
    checks.push({
      name: 'drift day: floored + capped children, in order',
      ok: matches,
      detail:
        `expected ${expected.map((e) => `${e.model}=$${e.usd}`).join(' ')} · ` +
        `got ${got.map((r) => `${r.model}=$${Number(r.cost)}`).join(' ') || '(none)'} (${drift.day})`,
    })
  }

  console.warn('')
  let failed = 0
  for (const c of checks) {
    if (!c.ok) failed += 1
    console.warn(`  ${c.ok ? 'OK  ' : 'FAIL'}  ${c.name.padEnd(46)} ${c.detail}`)
  }
  console.warn('')
  if (failed > 0) {
    console.error(`[fixture] ${failed} reconciliation check(s) FAILED — the fixture is not self-consistent.`)
    process.exitCode = 1
  }
}

function nextMonth(mk: string): string {
  const [y, m] = mk.split('-').map(Number) as [number, number]
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
