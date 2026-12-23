import { resilientFetch, parseRetryAfterMs } from '../utils/resilient-fetch'

export const BLOB_API_VERSION = '2023-11-03'
const STORAGE_SCOPE = 'https://storage.azure.com/.default'
const STORAGE_HOST_SUFFIXES = ['.blob.core.windows.net', '.blob.core.usgovcloudapi.net', '.blob.core.chinacloudapi.cn']
const DEFAULT_RETRY_AFTER_MS = 60_000

export type BlobFailure =
  | { kind: 'missing'; status: number; detail: string }
  | { kind: 'denied'; status: number; detail: string }
  | { kind: 'throttled'; retryAfterMs: number }
  | { kind: 'failed'; status: number | null; detail: string }

export type BlobOutcome<T> = { kind: 'ok'; value: T } | BlobFailure

export interface BlobEntry {
  name: string
  lastModified: string | null
  size: number | null
}

export type TokenProvider = () => Promise<string>

// why(security): the Azure Storage token goes only to Azure Storage hosts, so a mistyped or hostile container URL cannot collect it.
export function storageHostTakesToken(host: string): boolean {
  const h = host.toLowerCase()
  return STORAGE_HOST_SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length)
}

let credentialPromise: Promise<import('@azure/identity').DefaultAzureCredential> | null = null
let cached: { token: string; expiresOn: number } | null = null

export function _resetBlobTokenCache(): void {
  credentialPromise = null
  cached = null
}

export const defaultTokenProvider: TokenProvider = async () => {
  if (cached && cached.expiresOn - Date.now() > 120_000) return cached.token
  credentialPromise ??= (async () => {
    const { DefaultAzureCredential } = await import('@azure/identity')
    const mi = (process.env.NUXT_AZURE_MI_CLIENT_ID ?? '').trim()
    return new DefaultAzureCredential(mi ? { managedIdentityClientId: mi } : {})
  })()
  credentialPromise.catch(() => {
    credentialPromise = null
  })
  const credential = await credentialPromise
  const t = await credential.getToken(STORAGE_SCOPE)
  if (!t) throw new Error('no storage token was issued')
  cached = { token: t.token, expiresOn: t.expiresOnTimestamp }
  return t.token
}

export interface BlobReaderOptions {
  tokenProvider?: TokenProvider
  retries?: number
  deadline?: number
  timeoutMs?: number
}

export interface BlobBody {
  body: ReadableStream<Uint8Array>
  contentLength: number | null
}

export interface BlobReader {
  list(prefix: string, opts?: { delimiter?: string }): Promise<BlobOutcome<{ blobs: BlobEntry[]; prefixes: string[] }>>
  get(name: string): Promise<BlobOutcome<BlobBody>>
  getText(name: string, maxBytes: number): Promise<BlobOutcome<string>>
}

const unescapeXml = (s: string) =>
  s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) => {
    if (e === 'lt') return '<'
    if (e === 'gt') return '>'
    if (e === 'amp') return '&'
    if (e === 'quot') return '"'
    if (e === 'apos') return "'"
    return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
  })

const tag = (xml: string, name: string): string | null => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)
  return m ? unescapeXml(m[1]!) : null
}

export function parseListBlobs(xml: string): { blobs: BlobEntry[]; prefixes: string[]; nextMarker: string | null } {
  const blobs: BlobEntry[] = []
  for (const m of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
    const body = m[1]!
    const name = tag(body, 'Name')
    if (name === null) continue
    const size = tag(body, 'Content-Length')
    blobs.push({ name, lastModified: tag(body, 'Last-Modified'), size: size !== null && /^\d+$/.test(size) ? Number(size) : null })
  }
  const prefixes = [...xml.matchAll(/<BlobPrefix>([\s\S]*?)<\/BlobPrefix>/g)].map((m) => tag(m[1]!, 'Name')).filter((n): n is string => n !== null)
  const next = tag(xml, 'NextMarker')
  return { blobs, prefixes, nextMarker: next && next.length > 0 ? next : null }
}

export const CONTAINER_NOT_FOUND = 'container not found'

export function createBlobReader(containerUrl: string, opts: BlobReaderOptions = {}): BlobReader {
  const base = new URL(containerUrl)
  const wantsToken = storageHostTakesToken(base.hostname)
  const tokenProvider = opts.tokenProvider ?? defaultTokenProvider
  const callOpts = { retries: opts.retries, deadline: opts.deadline, timeoutMs: opts.timeoutMs }

  async function call(url: string): Promise<BlobOutcome<Response>> {
    const headers: Record<string, string> = { 'x-ms-version': BLOB_API_VERSION }
    try {
      if (wantsToken) headers.authorization = `Bearer ${await tokenProvider()}`
    } catch (e) {
      return { kind: 'failed', status: null, detail: `no storage token: ${e instanceof Error ? e.message : String(e)}` }
    }
    let res: Response
    try {
      res = await resilientFetch(url, { headers }, callOpts)
    } catch (e) {
      return { kind: 'failed', status: null, detail: e instanceof Error ? e.message : String(e) }
    }
    if (res.ok) return { kind: 'ok', value: res }
    const status = res.status
    const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'))
    const code = res.headers.get('x-ms-error-code')
    await res.arrayBuffer().catch(() => undefined)
    if (status === 429 || status === 503) return { kind: 'throttled', retryAfterMs: retryAfter ?? DEFAULT_RETRY_AFTER_MS }
    if (status === 404) return { kind: 'missing', status, detail: code === 'ContainerNotFound' ? CONTAINER_NOT_FOUND : 'not found' }
    if (status === 401 || status === 403) return { kind: 'denied', status, detail: 'grant read on the container' }
    return { kind: 'failed', status, detail: `HTTP ${status}${code ? ` ${code}` : ''}` }
  }

  const reader: BlobReader = {
    async list(prefix, o = {}) {
      const blobs: BlobEntry[] = []
      const prefixes: string[] = []
      let marker: string | null = null
      do {
        const u = new URL(base.href)
        u.searchParams.set('restype', 'container')
        u.searchParams.set('comp', 'list')
        if (prefix) u.searchParams.set('prefix', prefix)
        if (o.delimiter) u.searchParams.set('delimiter', o.delimiter)
        if (marker) u.searchParams.set('marker', marker)
        const out = await call(u.href)
        if (out.kind !== 'ok') return out
        const page = parseListBlobs(await out.value.text())
        blobs.push(...page.blobs)
        prefixes.push(...page.prefixes)
        marker = page.nextMarker
      } while (marker)
      return { kind: 'ok', value: { blobs, prefixes } }
    },
    async get(name) {
      const out = await call(`${base.href.replace(/\/+$/, '')}/${name.split('/').map(encodeURIComponent).join('/')}`)
      if (out.kind !== 'ok') return out
      const res = out.value
      if (!res.body) return { kind: 'failed', status: res.status, detail: 'empty body' }
      const len = res.headers.get('content-length')
      return { kind: 'ok', value: { body: res.body, contentLength: len && /^\d+$/.test(len) ? Number(len) : null } }
    },
    async getText(name, maxBytes) {
      const out = await reader.get(name)
      if (out.kind !== 'ok') return out
      if (out.value.contentLength !== null && out.value.contentLength > maxBytes) {
        await out.value.body.cancel().catch(() => undefined)
        return { kind: 'failed', status: null, detail: `${name} is larger than ${maxBytes} bytes` }
      }
      try {
        return { kind: 'ok', value: await new Response(out.value.body).text() }
      } catch (e) {
        return { kind: 'failed', status: null, detail: e instanceof Error ? e.message : String(e) }
      }
    },
  }
  return reader
}
