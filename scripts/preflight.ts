import net from 'node:net'
import { consola } from 'consola'

export type ProbeStatus = 'ok' | 'unreachable' | 'skipped'
export type ProbeErrorClass = 'timeout' | 'refused' | 'dns' | 'other'

export interface ServiceProbe {
  name: string
  critical: boolean
  status: ProbeStatus
  // why(security): only host:port is recorded, never the credential-bearing URL
  target: string | null
  latencyMs: number | null
  errorClass?: ProbeErrorClass
  error?: string
  reason?: string
}

const DEFAULT_TIMEOUT_MS = Number(process.env.PREFLIGHT_TIMEOUT_MS) || 5000
const CRITICAL_TIMEOUT_MS = Number(process.env.PREFLIGHT_CRITICAL_TIMEOUT_MS) || 30000

export function probeTcp(
  host: string,
  port: number,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; latencyMs: number; errorClass?: ProbeErrorClass; error?: string }> {
  return new Promise((resolve) => {
    const start = Date.now()
    const socket = new net.Socket()
    let settled = false
    const finish = (r: { ok: boolean; errorClass?: ProbeErrorClass; error?: string }) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ latencyMs: Math.max(0, Date.now() - start), ...r })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish({ ok: true }))
    socket.once('timeout', () => finish({ ok: false, errorClass: 'timeout', error: 'ETIMEDOUT' }))
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ?? 'EUNKNOWN'
      const errorClass: ProbeErrorClass =
        code === 'ECONNREFUSED' ? 'refused' : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'dns' : 'other'
      finish({ ok: false, errorClass, error: code })
    })
    socket.connect(port, host)
  })
}

export function parseHostPort(url: string | undefined, defaultPort: number): { host: string; port: number } | null {
  if (!url) return null
  try {
    const u = new URL(url)
    if (!u.hostname) return null
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port ? Number(u.port) : defaultPort }
  } catch {
    return null
  }
}

interface ServiceDef {
  name: string
  critical: boolean
  endpoint: { host: string; port: number } | null
  reason?: string
}

export function resolveServices(env: NodeJS.ProcessEnv = process.env): ServiceDef[] {
  const pg = parseHostPort(env.TOKENSCOPE_APP_DATABASE_URL || env.DATABASE_URL, 5432)
  const redis = parseHostPort(env.REDIS_URL, 6380)
  const kv = parseHostPort(env.AZURE_KEYVAULT_URL, 443)
  return [
    { name: 'postgres', critical: true, endpoint: pg, reason: pg ? undefined : 'DATABASE_URL unset' },
    { name: 'redis', critical: false, endpoint: redis, reason: redis ? undefined : 'REDIS_URL unset' },
    { name: 'keyVault', critical: false, endpoint: kv, reason: kv ? undefined : 'AZURE_KEYVAULT_URL unset' },
  ]
}

export async function probeServices(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  criticalTimeoutMs: number = CRITICAL_TIMEOUT_MS,
  probe: typeof probeTcp = probeTcp,
): Promise<ServiceProbe[]> {
  return Promise.all(
    resolveServices(env).map(async (s): Promise<ServiceProbe> => {
      if (!s.endpoint) {
        return { name: s.name, critical: s.critical, status: 'skipped', target: null, latencyMs: null, reason: s.reason }
      }
      const target = `${s.endpoint.host}:${s.endpoint.port}`
      const r = await probe(s.endpoint.host, s.endpoint.port, s.critical ? criticalTimeoutMs : timeoutMs)
      return {
        name: s.name,
        critical: s.critical,
        status: r.ok ? 'ok' : 'unreachable',
        target,
        latencyMs: r.latencyMs,
        errorClass: r.errorClass,
        error: r.error,
      }
    }),
  )
}

export function formatLine(s: ServiceProbe): string {
  if (s.status === 'skipped') return `${s.name}: skipped (${s.reason})`
  if (s.status === 'ok') return `${s.name}: ok ${s.target} (${s.latencyMs}ms)`
  return `${s.name}: UNREACHABLE ${s.target} [${s.errorClass}${s.error ? ` ${s.error}` : ''}] (${s.latencyMs}ms)`
}

export function criticalFailure(results: ServiceProbe[]): boolean {
  return results.some((s) => s.critical && s.status === 'unreachable')
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

export interface DatabaseUrlTlsCheck {
  insecure: boolean
  host: string | null
  reason?: string
}

export function checkDatabaseUrlTls(url: string | undefined): DatabaseUrlTlsCheck {
  if (!url) return { insecure: false, host: null }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { insecure: false, host: null }
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (LOOPBACK_HOSTS.has(host)) return { insecure: false, host }
  const sslmode = parsed.searchParams.get('sslmode')
  if (sslmode === 'verify-full') return { insecure: false, host }
  return { insecure: true, host, reason: sslmode ? `sslmode=${sslmode}` : 'no sslmode set' }
}

export function warnOnInsecureDatabaseTls(env: NodeJS.ProcessEnv = process.env): void {
  const result = checkDatabaseUrlTls(env.DATABASE_URL)
  if (result.insecure) {
    consola.warn(
      `[preflight] DATABASE_URL host '${result.host}' is non-loopback without sslmode=verify-full ` +
        `(${result.reason}) — the connection encrypts but does not authenticate the server. ` +
        'WARNING only; does not block boot. See infra/modules/keyvault-secrets.bicep.',
    )
  }
}

export async function runPreflight(): Promise<number> {
  warnOnInsecureDatabaseTls()
  const results = await probeServices()
  for (const s of results) {
    const line = formatLine(s)
    if (s.status === 'unreachable' && s.critical) console.error(`[preflight] ${line}`)
    else console.log(`[preflight] ${line}`)
  }
  if (criticalFailure(results)) {
    console.error('[preflight] a CRITICAL dependency is unreachable; aborting boot before migrations')
    return 1
  }
  console.log('[preflight] all critical dependencies reachable')
  return 0
}

// why(invariant): no top-level execution here; nitro imports probeServices() into the server at startup
