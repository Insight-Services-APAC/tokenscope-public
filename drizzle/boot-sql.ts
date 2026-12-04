import type postgres from 'postgres'

export type BootDb = postgres.ISql<Record<string, unknown>>

export interface PgErrorish {
  code?: string
  severity?: string
}

export function pgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null ? (err as PgErrorish).code : undefined
}

export interface BootDdl {
  assertSafeIdentifier(name: string, what: string): void
  execDdl(sql: BootDb, template: string, args: string[]): Promise<void>
}

export function bootDdl(tag: string): BootDdl {
  return {
    assertSafeIdentifier(name: string, what: string): void {
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
        throw new Error(`${tag} refusing to build DDL: ${what} '${name}' is not a plain lower-case identifier`)
      }
    },
    async execDdl(sql: BootDb, template: string, args: string[]): Promise<void> {
      const [row] = await sql<{ ddl: string }[]>`
        SELECT format(${template}::text, VARIADIC ${args}::text[]) AS ddl
      `
      if (!row?.ddl) throw new Error(`${tag} could not render DDL for: ${template}`)
      await sql.unsafe(row.ddl)
    },
  }
}
