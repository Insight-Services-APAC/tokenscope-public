import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ServerClock } from '../../shared/reports/clock'
import type { ProviderState, ProviderVendor } from '../../shared/reports/types'
import { dayMonth } from '../../shared/ai-budget/unit-opening'
import type { RecordingCheck, RecordingReadiness } from '../../shared/reports/recording-readiness'
import { resolveReportWindow } from '../reporting/params'
import { fetchFinanceTrustExtras, trustUsd, type FinanceTrustExtras } from '../reporting/finance-trust'
import { providerStatesForWindow } from '../reports/settling'
import { billedSettled } from '../billed/billed-settled'
import { loadOpenDecisionCount } from '../reconciliation/org-setup-store'
import { loadOrgSetupDecisions } from '../reconciliation/org-setup-read'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const EPS = 0.005

const SOURCE_NAME: Record<ProviderVendor, string> = { usage: 'the usage feeds', anthropic: 'the Anthropic bill', github: 'the GitHub bill' }

export function stillSettling(states: readonly ProviderState[]): RecordingReadinessFacts['settling'] {
  return states.flatMap((p) => (p.state === 'settling' && p.settlesAt ? [{ vendor: p.vendor, until: p.settlesAt.slice(0, 10) }] : []))
}

export function stillSettlingText(settling: RecordingReadinessFacts['settling']): string {
  if (settling.length === 0) return 'Finance shows this month as still settling.'
  const named = [...settling].sort((a, b) => b.until.localeCompare(a.until) || a.vendor.localeCompare(b.vendor))
  return `Still settling: ${named.map((s) => `${SOURCE_NAME[s.vendor]} until ${dayMonth(s.until)}`).join(', ')}.`
}

export interface RecordingReadinessFacts {
  month: string
  monthSettled: boolean
  settling: { vendor: ProviderVendor; until: string }[]
  anthropicBillArrived: boolean
  copilotConnected: boolean
  copilotBillArrived: boolean
  unallocatedUsd: number
  placementDecisions: number | null
}

// why(invariant): the same three parts Finance counts as not explained, so the check never reads lower than the trust table.
export function unchargedUsd(e: Pick<FinanceTrustExtras, 'anthropicUnallocatedUsd' | 'copilotUnallocatedUsd' | 'copilotUnclassifiedUsd'>): number {
  return e.anthropicUnallocatedUsd + e.copilotUnallocatedUsd + e.copilotUnclassifiedUsd
}

export function buildRecordingChecks(facts: RecordingReadinessFacts): RecordingCheck[] {
  const finance = { href: `/reporting?scope=finance&month=${facts.month}`, text: 'See the month on Finance' }
  const providers = { href: '/admin/reconciliation?tab=providers', text: 'Open Providers and reconciliation' }
  const checks: RecordingCheck[] = []

  const settled = facts.monthSettled
  checks.push({
    id: 'days-settled',
    ok: settled,
    title: settled ? 'Every day of the month is settled' : 'Some days of the month are not settled yet',
    detail: settled
      ? null
      : `${stillSettlingText(facts.settling)} Recording now writes down a month that is still filling.`,
    link: finance,
  })

  checks.push({
    id: 'anthropic-bill',
    ok: facts.anthropicBillArrived,
    title: facts.anthropicBillArrived ? 'The Anthropic bill for the month has arrived' : 'The Anthropic bill for the month has not arrived',
    detail: facts.anthropicBillArrived ? null : 'The bill lands after the month ends. A recorded month still takes it, as movement.',
    link: providers,
  })

  if (facts.copilotConnected) {
    checks.push({
      id: 'copilot-bill',
      ok: facts.copilotBillArrived,
      title: facts.copilotBillArrived ? 'The Copilot bill for the month has arrived' : 'No Copilot bill yet',
      detail: facts.copilotBillArrived ? null : 'Recording now writes Copilot down as pending.',
      link: providers,
    })
  }

  const unmatched = facts.unallocatedUsd >= EPS
  checks.push({
    id: 'unmatched-spend',
    ok: !unmatched,
    title: unmatched ? `${trustUsd(facts.unallocatedUsd)} is not charged to a Business Unit` : 'All spend is charged to a Business Unit',
    detail: null,
    link: { href: finance.href, text: 'See the unmatched spend' },
  })

  if (facts.placementDecisions !== null) {
    const waiting = facts.placementDecisions
    checks.push({
      id: 'placement',
      ok: waiting === 0,
      title:
        waiting === 0
          ? 'No placement is waiting for a decision'
          : `${waiting.toLocaleString('en-US')} ${waiting === 1 ? 'placement is' : 'placements are'} waiting for a decision`,
      detail: null,
      link: { href: '/admin/org-setup', text: 'Open Org setup' },
    })
  }
  return checks
}

// why(invariant): a bill counts as arrived by its rows and coverage, never its amount (a month can bill $0), and only reconciled GitHub enterprises are expected to bill or can hold it pending, as the bill worker collects only those.
// why(invariant): unmatched spend and the open decisions come from the functions the linked pages read (trust extras for Finance, the decisions read for Org setup), so those checks never disagree with the page they link to.
export async function recordingReadiness(tx: Tx, month: string, clock: ServerClock): Promise<RecordingReadiness> {
  const win = resolveReportWindow({ month }, { now: new Date(clock.now) })
  const start = win.startIso.slice(0, 10)
  const end = win.endIso.slice(0, 10)
  const extras = await fetchFinanceTrustExtras(tx, start, end)
  const [conn] = [
    ...(await tx.execute<{ connected: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM provider_enterprise
                      WHERE provider = 'github' AND reconciliation_mode = 'reconciled') AS connected`)),
  ]
  const { topSet } = await loadOpenDecisionCount(tx)
  const placementDecisions = topSet ? (await loadOrgSetupDecisions(tx as never, { today: clock.today, now: clock.now })).decisions.length : null
  const states = providerStatesForWindow(win, new Date(clock.now))
  const unsettledStates = states.filter((p) => p.state !== 'settled')
  const settling = stillSettling(states)
  const settled = await billedSettled(tx, new Date(clock.now), { from: start, to: end })
  const [missing] = [
    ...(await tx.execute<{ missing: number }>(sql`
      SELECT COUNT(*)::int AS missing FROM provider_enterprise e
       WHERE e.provider = 'github' AND e.reconciliation_mode = 'reconciled'
         AND (NOT EXISTS (SELECT 1 FROM copilot_pool_bill b
                           WHERE b.provider_enterprise_id = e.id AND b.month = ${start}::date
                             AND b.license_net_usd IS NOT NULL)
              OR EXISTS (SELECT 1 FROM copilot_pool_bill b
                          WHERE b.provider_enterprise_id = e.id AND b.month = ${start}::date
                            AND b.license_net_usd IS NULL AND COALESCE(b.usage_gross_usd, 0) > 0))`)),
  ]
  const monthDays = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000)
  return {
    month,
    checks: buildRecordingChecks({
      month,
      monthSettled: unsettledStates.length === 0,
      settling,
      anthropicBillArrived: settled.anthropic.completeDays.length >= monthDays,
      copilotConnected: conn?.connected === true,
      copilotBillArrived: (missing?.missing ?? 0) === 0,
      unallocatedUsd: unchargedUsd(extras),
      placementDecisions,
    }),
  }
}
