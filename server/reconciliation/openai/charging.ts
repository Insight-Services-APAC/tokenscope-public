import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Tx = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

// why(invariant): the days a dollar bill is due for: the workspace is pulled and on the dollar plan. Called after every save of either setting. The day of a switch belongs to what it switches to, as it does for the charge of a workspace that leaves the dollar plan.
export async function recordOpenAiBillDue(tx: Tx, connectionId: string, today: string): Promise<void> {
  const onwards = sql`datemultirange(daterange(${today}::date, NULL))`
  await tx.execute(sql`
    UPDATE provider_enterprise
       SET openai_bill_due = CASE WHEN reconciliation_mode = 'reconciled' AND openai_billing_plan = 'enterprise-usd'
                                  THEN openai_bill_due + ${onwards} ELSE openai_bill_due - ${onwards} END
     WHERE id = ${connectionId}::uuid`)
}

// why(invariant): charging on or off acts from the first day of the current UTC month; earlier months keep what they had, and their later corrections follow the same days. A plan that stops being the dollar plan ends the charge that day instead, because the month's earlier days were billed in dollars and could not be charged again.
export async function setOpenAiCharging(tx: Tx, connectionId: string, charge: boolean, now: Date, opts: { leavesDollars?: boolean } = {}): Promise<string> {
  const today = now.toISOString().slice(0, 10)
  const from = !charge && opts.leavesDollars ? today : `${today.slice(0, 7)}-01`
  const span = sql`datemultirange(daterange(${from}::date, NULL))`
  await tx.execute(sql`
    UPDATE provider_enterprise
       SET openai_charged = openai_charged ${charge ? sql`+` : sql`-`} ${span}
     WHERE id = ${connectionId}::uuid`)
  await tx.execute(sql`
    UPDATE openai_workspace_bill_day SET charged = ${charge}
     WHERE connection_id = ${connectionId}::uuid AND usage_day >= ${from}::date AND charged IS DISTINCT FROM ${charge}`)
  return from
}
