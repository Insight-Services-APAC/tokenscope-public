import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { FinanceOpenAiPanel } from '../../shared/reports/finance-openai'
import { COPILOT_UNCLASSIFIED_LANE } from '../../shared/usage/github-surface'
import { OPENAI_BILL_PRODUCTS, OPENAI_BILL_ROW_LABELS, OPENAI_BILL_UNMATCHED } from '../../shared/usage/openai-surface'
import { OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'
import { addMonths, codexUsageBetween } from '../ai-budget/forecast-loader'
import { spendBilled } from '../usage/spend/billed'
import { openaiReadWhole } from '../usage/spend/openai-unread'
import { addCharges, chargeGap, chargeOf, knownCharge } from '../usage/spend/charge'
import type { FinanceBillCheck } from './finance'
import type { UsageWindow } from './params'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface WorkspaceRow extends Record<string, unknown> {
  charged_from: string | null
  dollars: boolean | null
  credits: boolean | null
}

// why(provider): what the connected OpenAI workspaces say about a window that starts then: the first charged day, and the plan.
export async function workspacesIn(tx: Tx, start: string): Promise<{ chargedFrom: string | null; plan: 'dollars' | 'credits' | 'none' }> {
  const [w] = [
    ...(await tx.execute<WorkspaceRow>(sql`
      SELECT (SELECT MIN(lower(r))::text FROM provider_enterprise c, unnest(c.openai_charged) r
               WHERE c.provider = ${OPENAI_BILL_PROVIDER} AND r && daterange(${start}::date, NULL)) AS charged_from,
             bool_or(e.openai_billing_plan = 'enterprise-usd') AS dollars,
             bool_or(e.openai_billing_plan = 'enterprise-credits') AS credits
        FROM provider_enterprise e
       WHERE e.provider = ${OPENAI_BILL_PROVIDER} AND e.reconciliation_mode = 'reconciled'`)),
  ]
  return { chargedFrom: w?.charged_from ?? null, plan: w?.dollars ? 'dollars' : w?.credits ? 'credits' : 'none' }
}

// why(invariant): what the table under the check adds up to: every charge but the Copilot money that is held back or cannot be classified, plus OpenAI's.
function chargeableWith(check: FinanceBillCheck, copilotChargeback: boolean) {
  const held = copilotChargeback
    ? (check.copilotLanes.find((l) => l.lane === COPILOT_UNCLASSIFIED_LANE)?.usd ?? 0)
    : check.copilotChargebackUsd
  const o = check.openai!
  return addCharges(knownCharge(check.chargebackUsd - held), { usd: o.chargedUsd, complete: o.chargedComplete })
}

// why(provider): what Finance says about OpenAI beside the check, in one of two states: a bill was read, or it was not while people used Codex. undefined when neither is true, so an install without OpenAI gets the answer it always had.
export async function fetchFinanceOpenAi(
  tx: Tx,
  range: UsageWindow,
  check: FinanceBillCheck,
  opts: { copilotChargeback: boolean; today: string },
): Promise<FinanceOpenAiPanel | undefined> {
  const start = range.startIso.slice(0, 10)
  const end = range.endIso.slice(0, 10)
  if (!check.openai) {
    const codex = await codexUsageBetween(tx, start, end)
    if (codex.usd === 0 && !codex.unpriced) return undefined
    const { plan } = await workspacesIn(tx, start)
    const readEmpty = plan === 'dollars' && (await openaiReadWhole(tx, { from: start, to: end, today: opts.today }))
    return { state: 'no-bill', plan, codexUsd: codex.usd, codexUnpriced: codex.unpriced, ...(readEmpty ? { readEmpty: true as const } : {}) }
  }

  const window = { from: start, to: end, months: true }
  const provider = OPENAI_BILL_PROVIDER
  const { chargedFrom, plan } = await workspacesIn(tx, start)
  // why(invariant): while OpenAI is charged the lines are the charged ones, so they add up to the bar they stand under.
  const charged = check.openai.chargedUsd !== 0
  const products = await spendBilled(tx, { basis: charged ? 'charged' : 'billed', provider, window, groupBy: ['product'] })
  const days = await spendBilled(tx, { basis: 'billed', provider, window, groupBy: ['day'] })
  const byProduct = new Map(products.map((p) => [p.product!, chargeOf(p.usd, p.priced, p.unpriced)]))
  const amounts = OPENAI_BILL_PRODUCTS.flatMap((product) => {
    const c = byProduct.get(product)
    return c && c.usd !== 0 ? [{ product, label: OPENAI_BILL_ROW_LABELS[product], usd: c.usd, complete: c.complete, ...(chargeGap(c) === 'may-fall' ? { mayFall: true as const } : {}) }] : []
  })
  const thisMonth = opts.today.slice(0, 7)
  const lastDay = new Date(Date.parse(range.endIso) - 1).toISOString().slice(0, 10)
  const lastMonth = lastDay.slice(0, 7) < thisMonth ? lastDay.slice(0, 7) : thisMonth
  const rereadIn = addMonths(lastMonth, 1)
  const chargeable = chargeableWith(check, opts.copilotChargeback)
  return {
    state: 'read',
    lines: amounts.filter((a) => a.product !== OPENAI_BILL_UNMATCHED),
    unmatched: amounts.find((a) => a.product === OPENAI_BILL_UNMATCHED) ?? null,
    chargedFrom,
    chargedLater: chargedFrom !== null && chargedFrom >= end,
    // why(provider): only a workspace still read on the dollar plan has its days read again.
    provisionalUntil: plan === 'dollars' && thisMonth <= rereadIn ? rereadIn : null,
    unknownDays: days.filter((d) => d.unknown).map((d) => d.day!).sort(),
    chargeableUsd: chargeable.usd,
    chargeableComplete: chargeable.complete,
  }
}
