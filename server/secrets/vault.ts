// why(security): reads use the app identity; writes use a second identity whose role holds only setSecret on allow-listed names.
import { adminSecret, type AdminSecretName } from '../../shared/secrets/allow-list'

const API_VERSION = '7.4'
const SCOPE = 'https://vault.azure.net/.default'
const TIMEOUT_MS = 5_000
const PRESENCE_TTL_MS = 60_000
const PLACEHOLDER_TAG = 'tokenscope-state'
const SET_BY_TAG = 'tokenscope-set-by'
export const FOR_TAG = 'tokenscope-for'

const ENV_FALLBACK: Readonly<Record<AdminSecretName, string>> = {
  'mail-smtp-password': 'NUXT_MAIL_SMTP_PASSWORD',
  'mail-stop-link-secret': 'NUXT_MAIL_STOP_LINK_SECRET',
}

export type VaultErrorKind =
  | 'unreachable'
  | 'forbidden'
  | 'rejected'
  | 'error'
  | 'not-writable'
  | 'off-list'

export class VaultError extends Error {
  constructor(
    readonly kind: VaultErrorKind,
    readonly status: number | null = null,
    readonly code: string | null = null,
  ) {
    super(`vault ${kind}${status ? ` (HTTP ${status})` : ''}${code ? ` ${code}` : ''}`)
    this.name = 'VaultError'
  }
}

export interface SecretMeta {
  set: boolean
  versionId: string | null
  updatedAt: string | null
  setBy: string | null
  boundTo: string | null
}

export interface WriterStatus {
  writable: boolean
  reason: null | 'no-vault' | 'no-writer'
}

function vaultUrl(): string | null {
  const raw = (process.env.AZURE_KEYVAULT_URL ?? '').trim()
  if (!raw) return null
  return raw.endsWith('/') ? raw : `${raw}/`
}

const readerId = () => (process.env.AZURE_CLIENT_ID ?? '').trim() || undefined
const writerId = () => (process.env.NUXT_SECRET_WRITER_CLIENT_ID ?? '').trim() || null

export function writerStatus(): WriterStatus {
  if (!vaultUrl()) return { writable: false, reason: 'no-vault' }
  if (!writerId()) return { writable: false, reason: 'no-writer' }
  return { writable: true, reason: null }
}

function requireListed(name: string): AdminSecretName {
  if (!adminSecret(name)) throw new VaultError('off-list')
  return name as AdminSecretName
}

const credentials = new Map<string, { getToken(scope: string): Promise<{ token: string } | null> }>()

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VaultError('unreachable')), Math.max(1, ms))
  })
  return Promise.race([p, stalled]).finally(() => clearTimeout(timer))
}

async function token(clientId: string | undefined, budgetMs: number): Promise<string> {
  try {
    return await withDeadline(
      (async () => {
        const key = clientId ?? ''
        let c = credentials.get(key)
        if (!c) {
          const { ManagedIdentityCredential } = await import('@azure/identity')
          c = new ManagedIdentityCredential(clientId ? { clientId } : undefined)
          credentials.set(key, c)
        }
        const t = await c.getToken(SCOPE)
        if (!t?.token) throw new Error('no token')
        return t.token
      })(),
      budgetMs,
    )
  } catch {
    // why(security): the credential's message can name the identity endpoint, so errors say only that there was none.
    throw new VaultError('unreachable')
  }
}

interface VaultAnswer {
  status: number
  json: unknown
}

// why(security): the vault body is parsed but never returned in an error.
async function call(method: 'GET' | 'PUT', path: string, clientId: string | undefined, body?: unknown): Promise<VaultAnswer> {
  const url = vaultUrl()
  if (!url) throw new VaultError('not-writable')
  const startedAt = Date.now()
  const bearer = await token(clientId, TIMEOUT_MS)
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), Math.max(1, TIMEOUT_MS - (Date.now() - startedAt)))
  try {
    let res: Response
    try {
      res = await globalThis.fetch(`${url}${path}?api-version=${API_VERSION}`, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal,
      })
    } catch {
      throw new VaultError('unreachable')
    }
    let json: unknown = null
    try {
      json = await res.json()
    } catch {
      // why(provider): a vault response may carry no JSON body; json stays null.
    }
    return { status: res.status, json }
  } finally {
    clearTimeout(timer)
  }
}

function errorCode(json: unknown): string | null {
  const c = (json as { error?: { code?: unknown } } | null)?.error?.code
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(c) ? c : null
}

function fail(a: VaultAnswer): never {
  const kind: VaultErrorKind = a.status === 401 || a.status === 403 ? 'forbidden' : a.status >= 500 || a.status === 0 ? 'error' : 'rejected'
  throw new VaultError(kind, a.status, errorCode(a.json))
}

interface SecretBundle {
  value?: unknown
  id?: unknown
  attributes?: { updated?: unknown; enabled?: unknown }
  tags?: Record<string, unknown>
}

async function getBundle(name: AdminSecretName): Promise<SecretBundle | null> {
  const a = await call('GET', `secrets/${name}`, readerId())
  if (a.status === 404) return null
  if (a.status !== 200) fail(a)
  const b = a.json as SecretBundle | null
  if (!b || typeof b !== 'object') throw new VaultError('error', a.status)
  if (b.tags?.[PLACEHOLDER_TAG] === 'unset') return null
  if (b.attributes?.enabled === false) return null
  if (typeof b.value !== 'string' || b.value === '') return null
  return b
}

function versionOf(id: unknown): string | null {
  if (typeof id !== 'string') return null
  const m = /\/secrets\/[A-Za-z0-9-]{1,127}\/([A-Za-z0-9]{1,64})$/.exec(id)
  return m ? m[1]! : null
}

function metaOf(b: SecretBundle | null): SecretMeta {
  if (!b) return { set: false, versionId: null, updatedAt: null, setBy: null, boundTo: null }
  const u = b.attributes?.updated
  const tag = b.tags?.[SET_BY_TAG]
  return {
    set: true,
    versionId: versionOf(b.id),
    updatedAt: typeof u === 'number' && Number.isFinite(u) ? new Date(u * 1000).toISOString() : null,
    setBy: typeof tag === 'string' ? tag : null,
    boundTo: typeof b.tags?.[FOR_TAG] === 'string' ? (b.tags[FOR_TAG] as string) : null,
  }
}

export async function readSecret(name: string): Promise<string | null> {
  const n = requireListed(name)
  if (!vaultUrl()) {
    const v = process.env[ENV_FALLBACK[n]] ?? ''
    return v === '' ? null : v
  }
  const b = await getBundle(n)
  return b ? (b.value as string) : null
}

export async function readSecretBound(name: string): Promise<{ value: string; boundTo: string | null } | null> {
  const n = requireListed(name)
  if (!vaultUrl()) {
    const v = process.env[ENV_FALLBACK[n]] ?? ''
    return v === '' ? null : { value: v, boundTo: null }
  }
  const b = await getBundle(n)
  return b ? { value: b.value as string, boundTo: metaOf(b).boundTo } : null
}

export async function secretMeta(name: string): Promise<SecretMeta> {
  const n = requireListed(name)
  if (!vaultUrl()) {
    const present = (process.env[ENV_FALLBACK[n]] ?? '') !== ''
    return { set: present, versionId: null, updatedAt: null, setBy: present ? 'deploy' : null, boundTo: null }
  }
  return metaOf(await getBundle(n))
}

interface PresenceInfo {
  usable: boolean
  boundTo: string | null
}
const presence = new Map<string, { at: number; info: PresenceInfo }>()

export async function secretPresenceInfo(name: string, now: number = Date.now()): Promise<PresenceInfo> {
  const n = requireListed(name)
  const min = adminSecret(n)!.minLength
  if (!vaultUrl()) {
    const v = process.env[ENV_FALLBACK[n]] ?? ''
    return { usable: v.length >= Math.max(1, min), boundTo: null }
  }
  const hit = presence.get(n)
  if (hit && now - hit.at < PRESENCE_TTL_MS && now >= hit.at) return hit.info
  const b = await getBundle(n)
  const info: PresenceInfo = { usable: b !== null && (b.value as string).length >= min, boundTo: b ? metaOf(b).boundTo : null }
  presence.set(n, { at: now, info })
  return info
}

export async function secretPresence(name: string, now: number = Date.now()): Promise<boolean> {
  return (await secretPresenceInfo(name, now)).usable
}

export function clearPresenceCache(): void {
  presence.clear()
}

export async function writeSecret(name: string, value: string, opts: { boundTo?: string } = {}): Promise<{ versionId: string | null; updatedAt: string | null }> {
  const n = requireListed(name)
  const w = writerStatus()
  if (!w.writable) throw new VaultError('not-writable')
  const a = await call('PUT', `secrets/${n}`, writerId()!, { value, tags: { [SET_BY_TAG]: 'admin', ...(opts.boundTo ? { [FOR_TAG]: opts.boundTo } : {}) } })
  if (a.status < 200 || a.status >= 300) fail(a)
  presence.delete(n)
  const body = a.json as SecretBundle | null
  if (!body || typeof body !== 'object' || typeof body.id !== 'string') throw new VaultError('unreachable')
  const m = metaOf(body)
  if (!m.versionId) throw new VaultError('unreachable')
  return { versionId: m.versionId, updatedAt: m.updatedAt }
}

export interface WriterCheck {
  check: string
  ok: boolean
  detail: string
}

export async function probeWriter(): Promise<{ state: 'not-configured' | 'ok' | 'too-broad' | 'error'; checks: WriterCheck[] }> {
  if (!writerStatus().writable) return { state: 'not-configured', checks: [] }
  const id = writerId()!
  const checks: WriterCheck[] = []
  let broad = false
  let failed = false
  const probes: Array<{ check: string; run: () => Promise<VaultAnswer> }> = [
    { check: 'The writer cannot read a secret', run: () => call('GET', 'secrets/mail-smtp-password', id) },
    { check: 'The writer cannot write a secret off the allow-list', run: () => call('PUT', 'secrets/tokenscope-writer-probe', id, { value: 'probe' }) },
  ]
  for (const p of probes) {
    try {
      const a = await p.run()
      if (a.status === 403) {
        checks.push({ check: p.check, ok: true, detail: 'refused (HTTP 403)' })
      } else if (a.status === 401) {
        failed = true
        checks.push({ check: p.check, ok: false, detail: 'the writer could not sign in (HTTP 401)' })
      } else if (a.status === 200) {
        broad = true
        checks.push({ check: p.check, ok: false, detail: 'the vault allowed it' })
      } else {
        failed = true
        checks.push({ check: p.check, ok: false, detail: `unexpected answer (HTTP ${a.status})` })
      }
    } catch (e) {
      failed = true
      checks.push({ check: p.check, ok: false, detail: e instanceof VaultError ? e.message : 'no answer' })
    }
  }
  return { state: broad ? 'too-broad' : failed ? 'error' : 'ok', checks }
}
