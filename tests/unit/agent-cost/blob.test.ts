import { describe, it, expect, vi, afterEach } from 'vitest'
import { createBlobReader, parseListBlobs, storageHostTakesToken } from '../../../server/agent-cost/blob'

afterEach(() => vi.unstubAllGlobals())

const LIST = `<?xml version="1.0"?><EnumerationResults><Blobs>
<BlobPrefix><Name>exp/a&amp;b/</Name></BlobPrefix>
<Blob><Name>exp/x &amp; y.csv</Name><Properties><Last-Modified>Fri, 06 Nov 2026 06:00:00 GMT</Last-Modified><Content-Length>12</Content-Length></Properties></Blob>
</Blobs><NextMarker>m2</NextMarker></EnumerationResults>`

describe('blob host rule', () => {
  it('takes a token only for Azure Storage hosts', () => {
    expect(storageHostTakesToken('acct.blob.core.windows.net')).toBe(true)
    expect(storageHostTakesToken('acct.blob.core.usgovcloudapi.net')).toBe(true)
    expect(storageHostTakesToken('acct.blob.core.chinacloudapi.cn')).toBe(true)
    expect(storageHostTakesToken('127.0.0.1')).toBe(false)
    expect(storageHostTakesToken('blob.core.windows.net')).toBe(false)
    expect(storageHostTakesToken('acct.blob.core.windows.net.evil.example')).toBe(false)
    expect(storageHostTakesToken('evilblob.core.windows.net')).toBe(false)
  })

  it('sends the bearer token and version header to a storage host, and nothing to another host', async () => {
    const fetchMock = vi.fn(async () => new Response('<EnumerationResults><Blobs/></EnumerationResults>'))
    vi.stubGlobal('fetch', fetchMock)
    const tokenProvider = vi.fn(async () => 'tok')
    await createBlobReader('https://acct.blob.core.windows.net/c', { tokenProvider }).list('p/')
    const call = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }]
    expect(call[1].headers.authorization).toBe('Bearer tok')
    expect(call[1].headers['x-ms-version']).toBeTruthy()

    fetchMock.mockClear()
    tokenProvider.mockClear()
    await createBlobReader('http://127.0.0.1:9/c', { tokenProvider }).list('p/')
    const other = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }]
    expect(other[1].headers.authorization).toBeUndefined()
    expect(tokenProvider).not.toHaveBeenCalled()
  })
})

describe('list blobs', () => {
  it('parses names, prefixes and the continuation marker', () => {
    const p = parseListBlobs(LIST)
    expect(p.prefixes).toEqual(['exp/a&b/'])
    expect(p.blobs).toEqual([{ name: 'exp/x & y.csv', lastModified: 'Fri, 06 Nov 2026 06:00:00 GMT', size: 12 }])
    expect(p.nextMarker).toBe('m2')
  })

  it('follows the marker until it is empty', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (u: string) => {
      urls.push(u)
      return new Response(u.includes('marker=m2') ? '<EnumerationResults><Blobs><Blob><Name>b</Name></Blob></Blobs><NextMarker/></EnumerationResults>' : LIST)
    })
    const out = await createBlobReader('http://127.0.0.1:9/c').list('exp/')
    expect(urls).toHaveLength(2)
    expect(out.kind === 'ok' && out.value.blobs.map((b) => b.name)).toEqual(['exp/x & y.csv', 'b'])
  })
})

describe('blob answers', () => {
  const answer = (status: number, headers: Record<string, string> = {}) => {
    vi.stubGlobal('fetch', async () => new Response('', { status, headers }))
    return createBlobReader('http://127.0.0.1:9/c', { retries: 0 }).list('')
  }
  it('names a missing container, a refused read and throttling', async () => {
    expect(await answer(404, { 'x-ms-error-code': 'ContainerNotFound' })).toMatchObject({ kind: 'missing' })
    expect(await answer(403)).toMatchObject({ kind: 'denied', detail: expect.stringContaining('grant read on the container') })
    expect(await answer(429, { 'retry-after': '30' })).toEqual({ kind: 'throttled', retryAfterMs: 30_000 })
    expect(await answer(503)).toMatchObject({ kind: 'throttled' })
    expect(await answer(500)).toMatchObject({ kind: 'failed', status: 500 })
  })
})
