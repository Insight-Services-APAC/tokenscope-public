import { sql } from 'drizzle-orm'
import type { SpendTx } from './core'

export interface OwnOpenAiLine extends Record<string, unknown> {
  product: string
  usd: string | null
  charged: boolean
  complete: boolean
}

// why(rbac): the OpenAI bill tables are named for admins; this function answers only for the signed-in person (migration 0277).
export async function ownOpenAiBillLines(tx: SpendTx, window: { from: string; to: string }): Promise<OwnOpenAiLine[]> {
  return [...await tx.execute<OwnOpenAiLine>(sql`
    SELECT product, amount_usd::text AS usd, charged, complete FROM my_openai_bill_lines(${window.from}::date, ${window.to}::date)`)]
}
