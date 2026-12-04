import postgres from 'postgres'

export function runtimeDatabaseUrl(): string | undefined {
  const appUrl = process.env.TOKENSCOPE_APP_DATABASE_URL?.trim()
  if (appUrl) return appUrl
  return process.env.DATABASE_URL
}

export const RUNTIME_SESSION_PARAMETERS = { jit: 'off' } as const

const clientUrls = new WeakMap<object, string>()

export function createDbClient(
  url: string,
  options?: postgres.Options<Record<string, postgres.PostgresType>>,
): postgres.Sql<Record<string, unknown>> {
  const client = postgres(url, { ...options, infer: true })
  clientUrls.set(client, url)
  return client
}

export function clientUrl(client: object): string | undefined {
  return clientUrls.get(client)
}
