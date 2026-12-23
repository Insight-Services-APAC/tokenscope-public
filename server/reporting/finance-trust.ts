import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { isPlatformAdmin } from '../../shared/auth/roles'
import type {
  FinanceTrust,
  FinanceTrustAction,
  FinanceTrustRow,
} from '../../shared/reports/finance-trust'
import { shiftUtcDay } from '../../shared/reports/clock'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from '../usage/provider-retention'
import { COPILOT_UNCLASSIFIED_LANE } from '../../shared/usage/github-surface'
import { billRowsSql, type BillQuery } from '../usage/spend/billed'
import type { BilledSettled } from '../billed/billed-settled'
import type { FinanceBillCheck } from './finance'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface GithubUnmatched {
  enterpriseId: string | null
  accounts: number
  usd: number
}

export interface FinanceTrustExtras {
  m365On: boolean
  m365Through: string | null
  m365ProvisionalDays: number
  notIngestedPeople: number
  seatReadDay: string | null
  licencesRead: boolean
  seats: number
  seatsNotInTokenScope: number
  github: GithubUnmatched[]
  githubRetired?: boolean
  anthropicUnallocatedUsd: number
  copilotUnallocatedUsd: number
  copilotUnclassifiedUsd: number
}


const RETIRED_GITHUB = 'Copilot usage by account for this month is past the archive floor, so accounts with no person cannot be listed.'
interface ExtrasRow extends Record<string, unknown> {
  m365_on: boolean
  m365_through: string | null
  m365_provisional: number
  not_ingested: number
  seat_read_day: string | null
  licences_read: boolean
  seats: number
  seats_unplaced: number
  github: GithubRow[] | string | null
  github_retired: boolean
  anthropic_unallocated: string
  copilot_unallocated: string
  copilot_unclassified: string
}

interface GithubRow {
  enterprise_id: string | null
  accounts: number
  usd: number
}

// why(perf): one statement of scalar subqueries holds every read this section adds beyond the bill check, so the route stays inside the statement budget.
export async function fetchFinanceTrustExtras(tx: Tx, start: string, end: string): Promise<FinanceTrustExtras> {
  const month = { from: start, to: end, months: true }
  const unhomed = (only: Pick<BillQuery, 'provider' | 'chargeable'>): SQL =>
    billRowsSql({ basis: 'charged', window: month, ...only, scope: { where: sql`u.cost_owning_unit_id IS NULL` }, groupBy: ['provider'] })
  const [r] = [
    ...(await tx.execute<ExtrasRow>(sql`
      SELECT public.m365_usage_visible() AS m365_on,
             (SELECT to_char(MAX(day), 'YYYY-MM-DD') FROM m365_service_day
               WHERE state IN ('provisional', 'complete') AND day >= ${start}::date AND day < ${end}::date) AS m365_through,
             (SELECT COUNT(*)::int FROM m365_service_day
               WHERE state = 'provisional' AND day >= ${start}::date AND day < ${end}::date) AS m365_provisional,
             (SELECT COALESCE(MAX(not_ingested), 0)::int FROM m365_user_day
               WHERE day >= ${start}::date AND day < ${end}::date) AS not_ingested,
             (SELECT to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM m365_seat_read LIMIT 1) AS seat_read_day,
             COALESCE((SELECT licences_read_at IS NOT NULL FROM m365_seat_read LIMIT 1), false) AS licences_read,
             (SELECT COALESCE(SUM(seats), 0)::int FROM m365_seat_unit) AS seats,
             (SELECT COALESCE(SUM(seats) FILTER (WHERE org_unit_id IS NULL), 0)::int FROM m365_seat_unit) AS seats_unplaced,
             (SELECT COALESCE(jsonb_agg(g ORDER BY g.usd DESC), '[]'::jsonb)
                FROM (SELECT provider_enterprise_id::text AS enterprise_id,
                             COUNT(DISTINCT lower(actor_ref))::int AS accounts,
                             SUM(cost_usd)::float8 AS usd
                        FROM provider_usage_fact
                       WHERE provider = 'github' AND teammate_id IS NULL AND cost_usd IS NOT NULL
                         AND nullif(btrim(actor_ref), '') IS NOT NULL
                         AND date >= ${start}::date AND date < ${end}::date
                         AND date >= ${PROVIDER_ARCHIVE_FLOOR_SQL}
                       GROUP BY provider_enterprise_id
                       ORDER BY SUM(cost_usd) DESC
                       LIMIT 20) g) AS github,
             (${start}::date < ${PROVIDER_ARCHIVE_FLOOR_SQL}) AS github_retired,
             (SELECT COALESCE(SUM(c.usd), 0)::text
                FROM (${unhomed({ provider: 'anthropic' })}) c) AS anthropic_unallocated,
             (SELECT COALESCE(SUM(c.usd), 0)::text
                FROM (${unhomed({ provider: 'github', chargeable: true })}) c) AS copilot_unallocated,
             (SELECT COALESCE(SUM(c.usd), 0)::text
                FROM (${billRowsSql({ basis: 'charged', window: month, products: [COPILOT_UNCLASSIFIED_LANE], groupBy: ['product'] })}) c) AS copilot_unclassified`)),
  ]
  const rawGithub = r?.github ?? []
  const githubRows: GithubRow[] = typeof rawGithub === 'string' ? JSON.parse(rawGithub) : rawGithub
  return {
    m365On: r?.m365_on === true,
    m365Through: r?.m365_through ?? null,
    m365ProvisionalDays: r?.m365_provisional ?? 0,
    notIngestedPeople: r?.not_ingested ?? 0,
    seatReadDay: r?.seat_read_day ?? null,
    licencesRead: r?.licences_read === true,
    seats: r?.seats ?? 0,
    seatsNotInTokenScope: r?.seats_unplaced ?? 0,
    github: githubRows.map((g) => ({ enterpriseId: g.enterprise_id, accounts: g.accounts, usd: Number(g.usd) })),
    githubRetired: r?.github_retired === true,
    anthropicUnallocatedUsd: Number(r?.anthropic_unallocated ?? 0),
    copilotUnallocatedUsd: Number(r?.copilot_unallocated ?? 0),
    copilotUnclassifiedUsd: Number(r?.copilot_unclassified ?? 0),
  }
}

export interface FinanceTrustInput {
  windowLabel: string
  today: string
  bill: FinanceBillCheck
  settled: BilledSettled
  extras: FinanceTrustExtras
  role: string
  // why(provider): people used Codex in the month and no OpenAI bill was read, so the picture must not be called complete.
  openaiUnread?: boolean
}

const EPS = 0.005

export function trustUsd(n: number): string {
  return n.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: Math.abs(n) >= 100 || Number.isInteger(n) ? 0 : 2,
  })
}

export function trustDayLabel(day: string | null, today: string): string {
  if (!day) return 'Not counted yet'
  if (day === today) return 'today'
  if (day === shiftUtcDay(today, -1)) return 'yesterday'
  for (let n = 2; n <= 7; n++) if (day === shiftUtcDay(today, -n)) return `${n} days ago`
  return day
}

function pctOf(explained: number, billed: number, short: boolean): number {
  const raw = Math.floor((Math.min(explained, billed) / billed) * 100 + 1e-9)
  return short ? Math.min(raw, 99) : Math.min(raw, 100)
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

interface Gap {
  source: FinanceTrustRow['source']
  label: string
  usd: number
  what: string
}

export function buildFinanceTrust(input: FinanceTrustInput): FinanceTrust {
  const { bill, extras, settled, today } = input
  const admin = isPlatformAdmin(input.role)
  const rows: FinanceTrustRow[] = []
  const gaps: Gap[] = []
  const fixes: Gap[] = []
  let billed = 0
  let explained = 0

  const providerBill = (p: string) => bill.providers.find((x) => x.provider === p)
  const lanesUsd = (l: FinanceBillCheck['anthropicLanes']) => l.reduce((a, x) => a + x.usd, 0)

  const anthropicBill = providerBill('anthropic')?.billUsd ?? 0
  const anthropicCharged = Math.max(0, lanesUsd(bill.anthropicLanes) - extras.anthropicUnallocatedUsd)
  const anthropicGap = Math.max(0, anthropicBill - anthropicCharged)
  billed += anthropicBill
  explained += Math.min(anthropicBill, anthropicCharged)
  const anthropicWhat =
    'of the bill is not charged to a Business Unit. Accounts Anthropic reports that match no person are not stored, so TokenScope cannot name them.'
  if (anthropicGap >= EPS) gaps.push({ source: 'anthropic', label: 'Claude Code and Anthropic', usd: anthropicGap, what: 'not charged to a Business Unit' })
  rows.push({
    source: 'anthropic',
    label: 'Claude Code and Anthropic',
    preview: false,
    countedUpTo: trustDayLabel(settled.anthropic.settledThrough, today),
    delayNote: null,
    explained: anthropicBill > 0 ? `${pctOf(anthropicCharged, anthropicBill, anthropicGap >= EPS)}%` : 'No bill yet',
    missing:
      anthropicGap >= EPS
        ? `${trustUsd(anthropicGap)} ${anthropicWhat}${
            extras.anthropicUnallocatedUsd >= EPS
              ? ` ${trustUsd(extras.anthropicUnallocatedUsd)} of the charges have no Business Unit (Unallocated).`
              : ''
          }`
        : null,
    action: null,
  })

  const github = providerBill('github')
  const githubBill = github?.billUsd ?? 0
  const githubCharged = Math.max(
    0,
    bill.copilotChargebackUsd - extras.copilotUnclassifiedUsd - extras.copilotUnallocatedUsd,
  )
  const githubGap = Math.max(0, githubBill - githubCharged)
  const unmatchedAccounts = extras.github.reduce((a, g) => a + g.accounts, 0)
  const unmatchedUsd = extras.github.reduce((a, g) => a + g.usd, 0)
  const topEnterprise = extras.github[0]?.enterpriseId ?? null
  billed += githubBill
  explained += Math.min(githubBill, githubCharged)
  const githubParts: string[] = []
  let githubAction: FinanceTrustAction | null = null
  if (githubGap >= EPS) {
    githubParts.push(
      github?.unsettled
        ? `${trustUsd(githubGap)} of the bill is not charged yet: GitHub has not sent this month's licence charge.`
        : `${trustUsd(githubGap)} of the bill is not charged to a Business Unit.`,
    )
    if (extras.copilotUnclassifiedUsd >= EPS) {
      githubParts.push(`${trustUsd(extras.copilotUnclassifiedUsd)} is Copilot spend TokenScope cannot classify: it is counted and never charged.`)
    }
    if (extras.copilotUnallocatedUsd >= EPS) {
      githubParts.push(`${trustUsd(extras.copilotUnallocatedUsd)} of the charges have no Business Unit (Unallocated).`)
    }
    gaps.push({ source: 'github', label: 'GitHub Copilot', usd: githubGap, what: 'not charged to a Business Unit' })
  }
  if (unmatchedAccounts > 0 && unmatchedUsd >= EPS) {
    githubParts.push(
      `Separately, ${trustUsd(unmatchedUsd)} of Copilot usage from ${plural(unmatchedAccounts, 'account', 'accounts')} has no person. This is usage, not part of the bill gap.`,
    )
    if (admin && topEnterprise) {
      githubAction = { label: 'Match them', href: `/admin/reconciliation?tab=providers&unresolved=${topEnterprise}` }
    } else if (!admin) {
      githubParts.push('An admin matches them in Admin, Reconciliation.')
    }
    fixes.push({ source: 'github', label: 'GitHub Copilot', usd: unmatchedUsd, what: 'of usage not matched to a person' })
  }
  if (extras.githubRetired) githubParts.push(RETIRED_GITHUB)
  const githubMissing = githubParts.length > 0 ? githubParts.join(' ') : null
  rows.push({
    source: 'github',
    label: 'GitHub Copilot',
    preview: false,
    countedUpTo: trustDayLabel(settled.github.settledThrough, today),
    delayNote: null,
    explained: githubBill > 0 ? `${pctOf(githubCharged, githubBill, githubGap >= EPS)}%` : 'No bill yet',
    missing: githubMissing,
    action: githubAction,
  })

  if (extras.m365On) {
    const m = bill.microsoft
    const delayed = extras.m365ProvisionalDays > 0
    const priced = m && m.countedUsd !== null && m.fundingUsd !== null && m.fundingUsd > 0
    let creditsMissing: string | null = null
    let creditsAction: FinanceTrustAction | null = null
    let creditsExplained: string
    if (!m) {
      creditsExplained = 'No credits read yet'
    } else if (priced) {
      const funded = m.fundingUsd as number
      const gap = m.gapUsd ?? 0
      billed += funded
      explained += funded - gap
      creditsExplained = `${pctOf(funded - gap, funded, gap >= EPS)}% of credits, priced by you`
      if (gap >= EPS) {
        creditsMissing = `${trustUsd(gap)} of funded credits not counted yet.`
        gaps.push({ source: 'm365-credits', label: 'Microsoft 365 Copilot credits', usd: gap, what: 'not counted yet' })
      }
    } else {
      creditsExplained = `No dollar figure: ${m.countedIncomplete ?? (m.fundingIncomplete.join('; ') || 'no price entered')}`
    }
    if (!creditsMissing && extras.notIngestedPeople > 0) {
      creditsMissing = `Up to ${plural(extras.notIngestedPeople, 'person', 'people')} a day not added yet. Their credits are in the company figure, not per person.`
      if (admin) creditsAction = { label: 'Open Diagnostics', href: '/admin/diagnostics' }
    }
    rows.push({
      source: 'm365-credits',
      label: 'Microsoft 365 Copilot credits',
      preview: true,
      countedUpTo: extras.m365Through ? trustDayLabel(extras.m365Through, today) : 'Not read yet',
      delayNote: delayed ? "Microsoft's delay" : null,
      explained: creditsExplained,
      missing: creditsMissing,
      action: creditsAction,
    })

    const seatsMissing =
      extras.seatsNotInTokenScope > 0
        ? `${plural(extras.seatsNotInTokenScope, 'seat belongs', 'seats belong')} to people TokenScope does not have.`
        : null
    rows.push({
      source: 'm365-seats',
      label: 'Microsoft 365 Copilot seats',
      preview: true,
      countedUpTo: extras.seatReadDay ? trustDayLabel(extras.seatReadDay, today) : 'Not read yet',
      delayNote: null,
      explained: !extras.seatReadDay
        ? 'No seat read yet'
        : extras.licencesRead
          ? plural(extras.seats, 'seat', 'seats')
          : 'Licences not read yet',
      missing: seatsMissing,
      action: seatsMissing && admin ? { label: 'Open Diagnostics', href: '/admin/diagnostics' } : null,
    })
  }

  const pending = rows.filter((r) => r.missing !== null)
  const nothingMissing = pending.length === 0
  const shortfall = billed > 0 && explained + EPS < billed
  const explainedPct = billed > 0 ? pctOf(explained, billed, shortfall) : null
  const biggest = [...gaps].sort((a, b) => b.usd - a.usd)[0]
  const month = input.windowLabel

  let headline: string
  if (explainedPct === null) {
    headline = `The providers have no bill for ${month} yet, so there is nothing to check.`
  } else if (pending.length === 1 && pending[0]!.missing === RETIRED_GITHUB && gaps.length === 0 && fixes.length === 0) {
    headline = `TokenScope explains ${explainedPct}% of what the providers billed in ${month}. ${RETIRED_GITHUB}`
  } else if (nothingMissing) {
    headline = `TokenScope explains ${explainedPct}% of what the providers billed in ${month}. Nothing is missing.`
  } else if (biggest) {
    const lead = `TokenScope explains ${explainedPct}% of what the providers billed in ${month}.`
    headline = shortfall
      ? `${lead} The gap is ${biggest.label}: ${trustUsd(biggest.usd)} ${biggest.what}.`
      : `${lead} Still to fix: ${biggest.label}: ${trustUsd(biggest.usd)} ${biggest.what}.`
  } else if (fixes[0]) {
    headline = `TokenScope explains ${explainedPct}% of what the providers billed in ${month}. Still to fix: ${fixes[0].label}: ${trustUsd(fixes[0].usd)} ${fixes[0].what}.`
  } else {
    headline = `TokenScope explains ${explainedPct}% of what the providers billed in ${month}. Still to fix: ${pending[0]!.label}.`
  }

  const missed = bill.openai?.unreadDays?.length ?? 0
  const complete = nothingMissing && !input.openaiUnread && missed === 0
  if (input.openaiUnread) {
    headline = nothingMissing && explainedPct !== null
      ? `TokenScope explains ${explainedPct}% of the bills it can read in ${month}. It can't read OpenAI's.`
      : `${headline} It can't read OpenAI's bill.`
  } else if (bill.openai) {
    headline = `${headline} OpenAI's priced usage is not in this check, because TokenScope does not read OpenAI's invoice.${missed ? ` It was not read in full for ${missed} ${missed === 1 ? 'day' : 'days'}.` : ''}`
  }

  return {
    headline,
    explainedPct,
    nothingMissing: complete,
    rows,
    givingBack: {
      text: "Your project cost, by day, tool and project and never by person, can be pulled into your own systems, so it can be joined to Microsoft's analytics on the project.",
      systemAccess: admin ? { label: 'Set up the project cost feed', href: '/admin/system-access' } : null,
      adminNote: admin ? null : 'An admin can set up the project cost feed under Admin, System access.',
    },
  }
}
