import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import type { RealCost, RealCostState, SpendCube } from '../../shared/schemas/my-month'
import { formatUsd } from '../../shared/override-warnings'
import { AI_TOOL_LABEL, aiToolClassOf, type AiToolClass } from '../../shared/usage/me-ai-budget'
import { OPENAI_BILL_LABELS, OPENAI_BILL_OTHER, OPENAI_BILL_UNSPLIT } from '../../shared/usage/openai-surface'
import { billProviderOfProduct, LICENSED_TOOL_CLASS, OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'
import { resolveCopilotRatePlan } from '../governance/copilot-rate-plan'
import { loadGovernanceResolutionContext, resolveGithubVerdict } from '../governance/verdict'
import { ownOpenAiBillLines } from '../usage/spend'
import { ownOpenAiWorkspaces } from '../usage/spend/openai-unread'
import { getMyBilling } from './me-lens'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const { claude: CLAUDE, copilot: COPILOT, codex: CODEX } = LICENSED_TOOL_CLASS

interface Licence {
  plan: number | null
  seat: number | null
  billed: number | null
  free: boolean
  unknown: boolean
  incomplete: boolean
}

const empty = (): Licence => ({ plan: null, seat: null, billed: null, free: false, unknown: false, incomplete: false })
const cents = (n: number): string => n.toFixed(2)
const add = (a: number | null, b: number): number => (a ?? 0) + b

function describe(l: Licence): { how: string; cost: number | null; state: RealCostState } | null {
  const flat = l.plan === null && l.seat === null ? null : (l.plan ?? 0) + (l.seat ?? 0)
  if (flat !== null) {
    const fee = l.plan !== null ? `${formatUsd(flat)} a month, whatever I use` : `${formatUsd(flat)} a month for my seat`
    // why(invariant): a plan and billed use on one tool cannot be told apart in the usage, so they are one line whose split is not guessed.
    return l.billed !== null && l.billed > 0
      ? { how: `A ${formatUsd(flat)} a month ${l.plan !== null ? 'plan' : 'seat'} and ${formatUsd(l.billed)} of use charged`, cost: flat + l.billed, state: 'flat' }
      : { how: fee, cost: flat, state: 'flat' }
  }
  if (l.billed !== null) return { how: 'Pay for what I use', cost: l.billed, state: 'charged' }
  if (l.free) return { how: 'Free licence', cost: 0, state: 'free' }
  if (l.unknown) return { how: 'Plan not confirmed yet', cost: null, state: 'unknown' }
  return null
}

// why(perf): a reader that wants only the summary passes its own per-tool amounts; only the split by project needs the cube.
export async function buildRealCost(
  tx: Tx,
  args: { teammateId: string; clock: ServerClock; month: string } & ({ cube: SpendCube } | { usedByTool: Readonly<Record<string, number>>; unpricedTools: readonly string[] }),
): Promise<RealCost> {
  const { teammateId, clock, month } = args
  const cube = 'cube' in args ? args.cube : null
  const from = `${month}-01`
  const to = `${shiftUtcDay(from, 32).slice(0, 7)}-01`
  // why(invariant): a past month is read as of its last instant, the current one as of now.
  const asOf = month === clock.today.slice(0, 7) ? new Date(clock.now) : new Date(Date.parse(`${to}T00:00:00.000Z`) - 1)

  // why(invariant): money OpenAI billed for another product, or named no product for, is a line of its own: it is not Codex's and follows no Codex project.
  const openAiRest: readonly string[] = [OPENAI_BILL_OTHER, OPENAI_BILL_UNSPLIT]
  const licences = new Map<string, Licence>([CLAUDE, COPILOT, CODEX, ...openAiRest].map((k) => [k, empty()]))
  const of = (k: string): Licence | undefined => licences.get(k)

  const [plans, billing, openai, openaiPlans, seats] = await Promise.all([
    tx.execute<{ tool: string; usd: string }>(sql`
      SELECT DISTINCT ON (tool) tool, monthly_cost_usd::text AS usd
        FROM personal_subscription_declaration
       WHERE teammate_id = ${teammateId}::uuid
         AND declared_at < ${`${to}T00:00:00.000Z`}::timestamptz
         AND (revoked_at IS NULL OR revoked_at > ${`${from}T00:00:00.000Z`}::timestamptz)
       ORDER BY tool, declared_at DESC`),
    getMyBilling(tx, teammateId, [], asOf),
    ownOpenAiBillLines(tx, { from, to }),
    ownOpenAiWorkspaces(tx, { from, to, today: clock.today }),
    tx.execute<{ provider_enterprise_id: string; enterprise_slug: string; license_org: string | null; undated: boolean }>(sql`
      SELECT provider_enterprise_id::text AS provider_enterprise_id, enterprise_slug, license_org, created_at IS NULL AS undated
        FROM my_copilot_seats()
       WHERE created_at IS NULL OR created_at < ${`${to}T00:00:00.000Z`}::timestamptz`),
  ])

  for (const p of plans) {
    const l = of(aiToolClassOf(p.tool))
    if (l) l.plan = add(l.plan, Number(p.usd))
  }

  for (const s of billing.states) {
    // why(invariant): a Copilot seat is judged from the roster below, and OpenAI from its own read, which a reader with admin rights would otherwise count twice.
    const kind = aiToolClassOf(s.tool)
    if (kind === COPILOT || billProviderOfProduct(s.tool) === OPENAI_BILL_PROVIDER) continue
    const l = of(kind)
    if (!l) continue
    if (s.state === 'exempt') l.free = true
    if (s.state === 'charged') {
      if (s.usd !== null) l.billed = add(l.billed, Number(s.usd))
      if (s.charge_incomplete) l.incomplete = true
    }
  }

  const codex = of(CODEX)!
  for (const line of openai) {
    const l = of(line.product) ?? codex
    if (!line.charged) {
      l.free = true
      continue
    }
    if (line.usd !== null) l.billed = add(l.billed, Number(line.usd))
    if (!line.complete) l.incomplete = true
  }

  // why(invariant): a charged day the bill was never read for has a cost nobody knows, whatever the days that were read hold.
  if (openaiPlans.some((p) => p.unread)) codex.incomplete = true

  if (seats.length > 0) {
    const ctx = await loadGovernanceResolutionContext(tx as unknown as PostgresJsDatabase<typeof schema>)
    const copilot = of(COPILOT)!
    for (const seat of seats) {
      const verdict = resolveGithubVerdict(ctx, {
        providerEnterpriseId: seat.provider_enterprise_id,
        enterpriseSlug: seat.enterprise_slug,
        licenseOrg: seat.license_org,
      })
      if (verdict.exempt) {
        copilot.free = true
        continue
      }
      const { flatSeatPriceUsd } = await resolveCopilotRatePlan(tx, { providerEnterpriseId: seat.provider_enterprise_id, periodMonth: month })
      // why(invariant): the roster holds only today's seats, so one with no assignment date may not have been there in a past month.
      if (flatSeatPriceUsd === null || (seat.undated && month < clock.today.slice(0, 7))) copilot.incomplete = true
      else copilot.seat = add(copilot.seat, flatSeatPriceUsd)
    }
  }

  const toolOf = (cube?.tools ?? []).map((t) => t.key as AiToolClass)
  const fullPrice = new Map<AiToolClass, number>()
  const use = (k: AiToolClass, usd: number): void => void fullPrice.set(k, (fullPrice.get(k) ?? 0) + usd)
  if ('usedByTool' in args) for (const [tool, usd] of Object.entries(args.usedByTool)) use(aiToolClassOf(tool), Math.round(usd * 100) / 100)
  else for (const cell of args.cube.cells) use(toolOf[cell[2]]!, cell[6])
  const unpriced = new Set<string>('usedByTool' in args ? args.unpricedTools.map(aiToolClassOf) : args.cube.unpriced_tools.map((i) => toolOf[i]!))
  const usedSome = (k: string): boolean => (fullPrice.get(k as AiToolClass) ?? 0) > 0 || unpriced.has(k)

  // why(invariant): a usage-billed OpenAI workspace is read from its lines, a credit one has no amount per person; any other use of Codex with no plan declared has a cost nobody knows.
  const confirmed = openaiPlans.some((p) => p.billing_plan === 'enterprise-usd' || p.billing_plan === 'enterprise-credits')
  if (!confirmed && codex.plan === null && codex.billed === null && usedSome(CODEX)) codex.unknown = true

  const out: RealCost['licences'] = []
  let flat = 0
  let charged = 0
  let atLeast = false
  let special = false
  let full = 0
  let cost = 0
  const projects = new Map<string, { name: string; usd: number }>()
  for (const [kind, l] of licences) {
    const used = fullPrice.get(kind as AiToolClass) ?? 0
    const rest = openAiRest.includes(kind)
    const known = describe(l)
    if (rest && known?.cost === 0 && known.state === 'charged' && !l.incomplete) continue
    // why(invariant): usage about whose cost nothing is known is shown as unknown rather than left out of the total, and alone it is no reason to show the real cost at all.
    const line = known ?? (usedSome(kind) || l.incomplete ? { how: 'Not known', cost: null, state: 'unknown' as const } : null)
    if (!line) continue
    out.push({
      key: kind,
      label: rest ? OPENAI_BILL_LABELS[kind]! : AI_TOOL_LABEL[kind as AiToolClass],
      how: line.how,
      full_price_usd: rest ? null : cents(used),
      cost_usd: line.cost === null ? null : cents(line.cost),
      state: line.state,
    })
    flat += (l.plan ?? 0) + (l.seat ?? 0)
    charged += l.billed ?? 0
    full += rest ? (line.cost ?? 0) : used
    cost += line.cost ?? 0
    atLeast ||= line.cost === null || l.incomplete
    special ||= l.free || (known !== null && known.state !== 'charged')
    // why(invariant): billed use follows the projects of that tool's use; beside a flat plan nobody knows which use was billed, so it is placed on none.
    if (!cube || l.billed === null || l.plan !== null || used <= 0) continue
    for (const cell of cube.cells) {
      const project = cube.projects[cell[1]]
      if (toolOf[cell[2]] !== kind || !project) continue
      const at = projects.get(project.key) ?? { name: project.label, usd: 0 }
      at.usd += (l.billed * cell[6]) / used
      projects.set(project.key, at)
    }
  }

  return {
    differs: special && (atLeast || Math.abs(full - cost) >= 0.005),
    total_usd: cents(flat + charged),
    flat_usd: cents(flat),
    charged_usd: cents(charged),
    at_least: atLeast,
    licences: out,
    projects: [...projects]
      .map(([code, p]) => ({ code, name: p.name, usd: cents(p.usd) }))
      .filter((p) => Number(p.usd) > 0)
      .sort((a, b) => Number(b.usd) - Number(a.usd) || a.code.localeCompare(b.code)),
  }
}
