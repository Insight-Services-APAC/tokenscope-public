import { promises as dnsPromises } from 'node:dns'
import { resolveServices, probeTcp } from '../../scripts/preflight'

const PRIVATE_IP = /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./

export type NetVerdict =
  | 'ok'
  | 'dns-only'
  | 'dns-public-zone-not-linked'
  | 'unreachable'
  | 'dns-fail'
  | 'public-ok'
  | 'not-wired'

export interface NetCheckRecord {
  service: string
  category: 'data-plane' | 'azure-monitor' | 'reference'
  host: string
  port: number
  expectedZone: string
  expectPrivate: boolean
  addresses: string[]
  resolvesPrivate: boolean
  dnsError?: string
  reachable: boolean | null
  tcpLatencyMs: number | null
  tcpError?: string
  verdict: NetVerdict
}

export interface NetCheckReport {
  generatedNote: string
  vnetHint: string
  records: NetCheckRecord[]
  summary: {
    total: number
    ok: number
    dnsOnly: number
    zoneNotLinked: number
    unreachable: number
    dnsFail: number
    notWired: number
  }
  itReport: string
}

const NOT_WIRED_SERVICES: ReadonlySet<string> = new Set(['redis'])

export function classify(r: Omit<NetCheckRecord, 'verdict'>): NetVerdict {
  const dnsAbsent = Boolean(r.dnsError) || (r.expectPrivate && !r.resolvesPrivate)
  if (dnsAbsent && NOT_WIRED_SERVICES.has(r.service)) return 'not-wired'
  if (r.dnsError) return 'dns-fail'
  if (r.expectPrivate && !r.resolvesPrivate) return 'dns-public-zone-not-linked'
  if (r.reachable === false) return 'unreachable'
  if (!r.expectPrivate) return 'public-ok'
  if (r.reachable === null) return 'dns-only'
  return 'ok'
}

export function summarize(records: NetCheckRecord[]): NetCheckReport['summary'] {
  return {
    total: records.length,
    ok: records.filter((r) => r.verdict === 'ok' || r.verdict === 'public-ok').length,
    dnsOnly: records.filter((r) => r.verdict === 'dns-only').length,
    zoneNotLinked: records.filter((r) => r.verdict === 'dns-public-zone-not-linked').length,
    unreachable: records.filter((r) => r.verdict === 'unreachable').length,
    dnsFail: records.filter((r) => r.verdict === 'dns-fail').length,
    notWired: records.filter((r) => r.verdict === 'not-wired').length,
  }
}

const DATA_PLANE_ZONE: Record<string, string> = {
  postgres: 'privatelink.postgres.database.azure.com',
  redis: 'privatelink.redis.cache.windows.net',
  keyVault: 'privatelink.vaultcore.azure.net',
}

export interface NetworkCheckOptions {
  concurrency?: number
  tcpTimeoutMs?: number
}

// why(provider): dial only api.monitor.azure.com; its AMPLS siblings share one endpoint and some do not listen, so dialling them is a permanent false red.
export function monitorTargets(wsid: string): Array<{ host: string; zone: string; dial: boolean }> {
  if (!wsid) return []
  const MON = 'privatelink.monitor.azure.com'
  return [
    { host: 'api.monitor.azure.com', zone: MON, dial: true },
    { host: `${wsid}.oms.opinsights.azure.com`, zone: 'privatelink.oms.opinsights.azure.com', dial: false },
    { host: `${wsid}.ods.opinsights.azure.com`, zone: 'privatelink.ods.opinsights.azure.com', dial: false },
    { host: 'global.in.ai.monitor.azure.com', zone: MON, dial: false },
    { host: 'profiler.monitor.azure.com', zone: MON, dial: false },
    { host: 'live.monitor.azure.com', zone: MON, dial: false },
    { host: 'diagservices-query.monitor.azure.com', zone: MON, dial: false },
    { host: 'snapshot.monitor.azure.com', zone: MON, dial: false },
    { host: 'scadvisorcontentpl.blob.core.windows.net', zone: 'privatelink.blob.core.windows.net', dial: false },
    { host: 'global.handler.control.monitor.azure.com', zone: MON, dial: false },
  ]
}

export function buildItReport(records: NetCheckRecord[], vnetHint: string): string {
  if (records.length > 0 && !records.some((r) => r.expectPrivate)) {
    return 'This install was deployed without private networking, so no private address is expected.'
  }
  const byZone = (recs: NetCheckRecord[]) => {
    const m = new Map<string, NetCheckRecord[]>()
    for (const r of recs) {
      const list = m.get(r.expectedZone) ?? []
      list.push(r)
      m.set(r.expectedZone, list)
    }
    return [...m.entries()]
  }
  const linkedZones = byZone(records.filter((r) => r.expectPrivate && r.resolvesPrivate))
  const notLinkedZones = byZone(
    records.filter((r) => r.expectPrivate && !r.resolvesPrivate && r.verdict !== 'not-wired'),
  )
  const ex = (rs: NetCheckRecord[]) => {
    const r = rs[0]!
    const n = rs.length > 1 ? `${rs.length} records, e.g. ` : ''
    return `${n}${r.host} → ${r.addresses[0] ?? '(none)'}`
  }
  const lines: string[] =
    notLinkedZones.length === 0
      ? [
          `TokenScope dev — every privatelink zone resolves to a PRIVATE address from ${vnetHint}.`,
          `(That proves the zones are LINKED. It does not prove they point at the endpoint of the scope`,
          ` holding our workspace — a record owned by another team's AMPLS resolves private too, and`,
          ` queries still fail closed with PrivateLinkValidationFailedError. Only a real query proves that.)`,
        ]
      : [
          `TokenScope dev — on ${vnetHint} these do NOT resolve to a private endpoint (a public answer, or no answer at all).`,
          `Please link these ${notLinkedZones.length} zone(s) to the VNet:`,
          '',
          ...notLinkedZones.map(([z, rs]) => `   ${z}   (e.g. ${ex(rs)} → should resolve to the AMPLS private endpoint)`),
          '',
          `(Resolving privately: ${linkedZones.map(([z]) => z).join(', ') || 'none'})`,
        ]
  return lines.join('\n')
}

export async function runNetworkCheck(
  env: NodeJS.ProcessEnv = process.env,
  opts: NetworkCheckOptions = {},
): Promise<NetCheckReport> {
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 1))
  const tcpTimeoutMs = Math.max(1, Math.floor(opts.tcpTimeoutMs ?? 4000))
  const wsid = env.NUXT_LOG_ANALYTICS_WORKSPACE_ID ?? ''
  const vnetHint = env.NUXT_DEV_VNET_NAME ?? 'vnet-tokenscope-example'
  type Target = Pick<NetCheckRecord, 'service' | 'category' | 'host' | 'port' | 'expectedZone' | 'expectPrivate'> & {
    dial: boolean
  }
  // why(invariant): only the template's own 'false' relaxes this; an install that does not say stays strict, so a broken private DNS link still alerts.
  const expectPrivate = env.NUXT_PRIVATE_NETWORKING !== 'false'
  const targets: Target[] = []

  for (const s of resolveServices(env)) {
    if (!s.endpoint) continue
    targets.push({
      service: s.name,
      category: 'data-plane',
      host: s.endpoint.host,
      port: s.endpoint.port,
      expectedZone: DATA_PLANE_ZONE[s.name] ?? '(unknown)',
      expectPrivate,
      dial: true,
    })
  }

  for (const t of monitorTargets(wsid)) {
    targets.push({
      service: t.host,
      category: 'azure-monitor',
      host: t.host,
      port: 443,
      expectedZone: t.zone,
      expectPrivate,
      dial: t.dial,
    })
  }

  // why(provider): do not point the reader at api.monitor.azure.com; that host 404s the Log Analytics query path.
  targets.push({
    service: 'api.loganalytics.io (LA query SDK default — resolves private on dev)',
    category: 'reference',
    host: 'api.loganalytics.io',
    port: 443,
    expectedZone: '(SDK default; resolves private via the monitor PE on dev)',
    expectPrivate: false,
    dial: true,
  })

  const probeTarget = async (t: Target): Promise<NetCheckRecord> => {
    let addresses: string[] = []
    let resolvesPrivate = false
    let dnsError: string | undefined
    try {
      const addrs = await dnsPromises.lookup(t.host, { all: true })
      addresses = addrs.map((a) => a.address)
      resolvesPrivate = addresses.some((ip) => PRIVATE_IP.test(ip))
    } catch (e) {
      dnsError = e instanceof Error ? e.message : String(e)
    }
    let reachable: boolean | null = null
    let tcpLatencyMs: number | null = null
    let tcpError: string | undefined
    if (!dnsError && t.dial) {
      const p = await probeTcp(t.host, t.port, tcpTimeoutMs)
      reachable = p.ok
      tcpLatencyMs = p.latencyMs
      if (!p.ok) tcpError = `${p.errorClass ?? 'other'}${p.error ? ` ${p.error}` : ''}`
    }
    const { dial, ...wire } = t
    void dial
    const partial = { ...wire, addresses, resolvesPrivate, dnsError, reachable, tcpLatencyMs, tcpError }
    return { ...partial, verdict: classify(partial) }
  }

  const records: NetCheckRecord[] = new Array<NetCheckRecord>(targets.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
    for (;;) {
      const i = nextIndex++
      if (i >= targets.length) return
      records[i] = await probeTarget(targets[i]!)
    }
  })
  await Promise.all(workers)

  const summary = summarize(records)

  return {
    generatedNote: 'Resolved from inside the dev Container App — the only client inside the VNet perimeter.',
    vnetHint,
    records,
    summary,
    itReport: buildItReport(records, vnetHint),
  }
}
