import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../../drizzle/schema'
import type { Adapter, ReconcileProvider } from '../types'
import type { ResolvedCredential } from '../credentials'
import { createAnthropicAdapter } from './anthropic'
import { createGithubAdapter } from './github'
import { createGithubIdentityResolver } from './github-identity'

type Db = PostgresJsDatabase<typeof schema>

export type AnthropicApiKind = 'enterprise-analytics' | 'claude-code-admin'

export interface AdapterScope {
  externalRef: string
  credential: ResolvedCredential
  apiKind?: AnthropicApiKind | null
}

export type AdapterFactory = (db: Db, scope: AdapterScope) => Adapter

export type IdentityResolver = (db: Db) => Promise<{ provider: ReconcileProvider; upserts: number; failed: string[]; noCredential: number }>

export const ADAPTER_FACTORIES: Partial<Record<ReconcileProvider, AdapterFactory>> = {
  anthropic: createAnthropicAdapter,
  github: createGithubAdapter,
}

export const IDENTITY_RESOLVERS: IdentityResolver[] = [createGithubIdentityResolver()]
