// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

const resolvers = vi.hoisted(() => [] as (() => Promise<unknown>)[])
vi.mock('../../../server/reconciliation/adapters/registry', () => ({ IDENTITY_RESOLVERS: resolvers }))

const { runIdentitySync } = await import('../../../server/workers/identity-sync')

describe('identity-sync: what failed', () => {
  it('adds up the enterprises that failed and a resolver that throws, and keeps the first by class', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolvers.splice(
      0,
      resolvers.length,
      async () => ({ provider: 'github', upserts: 3, failed: ['ent-a: code ECONNRESET', 'ent-b: HTTP 403'], noCredential: 1 }),
      async () => {
        throw new TypeError('for nobody@example.com')
      },
    )
    try {
      expect(await runIdentitySync({} as never)).toEqual({
        resolversRun: 1,
        resolversErrored: 1,
        upserts: 3,
        scopesSkippedNoCredential: 1,
        partsFailed: 3,
        firstPartFailure: 'ent-a: code ECONNRESET',
      })
      resolvers.shift()
      expect((await runIdentitySync({} as never)).firstPartFailure).toBe('TypeError')
    } finally {
      warn.mockRestore()
    }
  })

  it('a clean run, or one that only lacks a credential, has no failed part', async () => {
    resolvers.splice(0, resolvers.length, async () => ({ provider: 'github', upserts: 0, failed: [], noCredential: 1 }))
    expect(await runIdentitySync({} as never)).toMatchObject({ partsFailed: 0, scopesSkippedNoCredential: 1 })
  })
})
