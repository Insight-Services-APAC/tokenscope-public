// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { _resetGraphTokenCache, listDirectoryRoster } from '../../../server/azure/directory'

const TOKEN_URL = 'https://login.example.test/token'
const BASE = 'https://graph.example.test/v1.0'
const SKU = '639dec6b-bb19-468b-871c-c5c441c4b0cb'
let urls: string[] = []

const user = (id: string, extra: Record<string, unknown>) => ({
  id, mail: `${id}@x.test`, userPrincipalName: `${id}@x.test`, displayName: id, manager: null, ...extra,
})

beforeEach(() => {
  process.env.NUXT_GRAPH_DIRECTORY_MODE = 'graph'
  process.env.NUXT_GRAPH_BASE_URL = BASE
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID = 'cid'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET = 'secret'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL = TOKEN_URL
  _resetGraphTokenCache()
  urls = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = String(input)
    if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
    urls.push(url)
    return new Response(
      JSON.stringify({
        value: [
          user('held', { assignedLicenses: [{ skuId: SKU.toUpperCase(), disabledPlans: [] }, { skuId: SKU }] }),
          user('none', { assignedLicenses: [] }),
          user('absent', {}),
          user('odd', { assignedLicenses: null }),
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('the bulk directory read and licences', () => {
  it('asks for assignedLicenses, and keeps absent apart from none', async () => {
    const read = await listDirectoryRoster()
    expect(new URL(urls[0]!).searchParams.get('$select')?.split(',')).toContain('assignedLicenses')
    const sku = (id: string) => read.entries.find((e) => e.user.oid === id)!.skuIds
    expect(sku('held')).toEqual([SKU])
    expect(sku('none')).toEqual([])
    expect(sku('absent')).toBeNull()
    expect(sku('odd')).toBeNull()
  })
})
