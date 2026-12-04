import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

const dialect = new PgDialect()

export interface Issued {
  text: string
  params: unknown[]
}

export function render(q: SQL): Issued {
  const { sql, params } = dialect.sqlToQuery(q)
  return { text: sql.replace(/\s+/g, ' ').trim(), params }
}

export type Responder = (issued: Issued, index: number) => unknown[]

export function capturingTx(respond: Responder = () => []) {
  const issued: Issued[] = []
  const tx = {
    execute: async (q: SQL) => {
      const one = render(q)
      issued.push(one)
      return respond(one, issued.length - 1)
    },
  }
  return { tx: tx as never, issued }
}
