// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi } from 'vitest'
import { buildItReport, classify, monitorTargets, runNetworkCheck, summarize, type NetCheckRecord } from '../../../server/azure/network-check'

vi.mock('node:dns', async (original) => {
  const dns = await original<typeof import('node:dns')>()
  const promises = { ...dns.promises, lookup: async () => [{ address: '20.1.2.3', family: 4 }] }
  return { ...dns, promises, default: { ...dns, promises } }
})
vi.mock('../../../scripts/preflight', async (original) => ({
  ...(await original<typeof import('../../../scripts/preflight')>()),
  probeTcp: async () => ({ ok: false, latencyMs: 1, errorClass: 'timeout' }),
}))

const base = {
  category: 'data-plane' as const,
  host: 'x',
  port: 443,
  expectedZone: 'z',
  expectPrivate: true,
  addresses: [],
  resolvesPrivate: false,
  reachable: null,
  tcpLatencyMs: null,
}

describe('classify — the not-wired exemption', () => {
  it('a redis DNS failure is not-wired, not dns-fail', () => {
    expect(classify({ ...base, service: 'redis', dnsError: 'ENOTFOUND' })).toBe('not-wired')
  })

  it('a redis that RESOLVES privately but is down stays unreachable — DNS wired means the premise is false', () => {
    expect(
      classify({ ...base, service: 'redis', resolvesPrivate: true, addresses: ['10.0.0.1'], reachable: false }),
    ).toBe('unreachable')
  })

  it('a WIRED redis (resolves private, reachable) shows ok — the exemption covers failures only', () => {
    expect(
      classify({ ...base, service: 'redis', resolvesPrivate: true, addresses: ['10.0.0.1'], reachable: true }),
    ).toBe('ok')
  })

  it('the same failures on any other service stay red', () => {
    expect(classify({ ...base, service: 'postgres', dnsError: 'ENOTFOUND' })).toBe('dns-fail')
    expect(
      classify({ ...base, service: 'postgres', resolvesPrivate: true, addresses: ['10.0.0.1'], reachable: false }),
    ).toBe('unreachable')
  })
})

describe('runNetworkCheck: the template says whether private addresses are expected', () => {
  const env = { DATABASE_URL: 'postgres://u:p@db.example.test:5432/x' } as unknown as NodeJS.ProcessEnv
  const expected = async (e: NodeJS.ProcessEnv) => {
    const { records } = await runNetworkCheck(e, { concurrency: 20 })
    return records.filter((r) => r.category !== 'reference').map((r) => r.expectPrivate)
  }

  it("expects none on an install deployed without private networking, and still reports a dead database", async () => {
    const open = { ...env, NUXT_PRIVATE_NETWORKING: 'false' }
    expect(new Set(await expected(open))).toEqual(new Set([false]))
    const { records, itReport } = await runNetworkCheck(open, { concurrency: 20 })
    expect(records.find((r) => r.service === 'postgres')!.verdict).toBe('unreachable')
    expect(records.flatMap((r) => r.addresses).every((a) => a === '20.1.2.3')).toBe(true)
    expect(itReport).toContain('without private networking')
  })

  it('stays strict on a private install, and on one that does not say', async () => {
    expect(new Set(await expected({ ...env, NUXT_PRIVATE_NETWORKING: 'true' }))).toEqual(new Set([true]))
    expect(new Set(await expected(env))).toEqual(new Set([true]))
  })

  it('the template passes the same switch that makes the endpoints private', () => {
    const app = readFileSync('infra/modules/container-app.bicep', 'utf8')
    expect(app).toContain("{ name: 'NUXT_PRIVATE_NETWORKING', value: internalIngress ? 'true' : 'false' }")
    expect(readFileSync('infra/main.bicep', 'utf8')).toMatch(/internalIngress: enablePrivateNetworking\n/)
  })
})

describe('summarize — not-wired counts in its own bucket, never as a failure', () => {
  it('splits the buckets correctly', () => {
    const rec = (service: string, verdict: NetCheckRecord['verdict']): NetCheckRecord => ({
      ...base,
      service,
      verdict,
    })
    const s = summarize([
      rec('postgres', 'ok'),
      rec('keyVault', 'ok'),
      rec('redis', 'not-wired'),
      rec('monitor', 'unreachable'),
      rec('snapshot.monitor.azure.com', 'dns-only'),
    ])
    expect(s).toEqual({ total: 5, ok: 2, dnsOnly: 1, zoneNotLinked: 0, unreachable: 1, dnsFail: 0, notWired: 1 })
  })
})

describe('buildItReport — the all-clear cannot be printed over a failure', () => {
  const monitor = (over: Partial<NetCheckRecord>): NetCheckRecord =>
    ({
      ...base,
      service: 'api.monitor.azure.com',
      category: 'azure-monitor',
      expectedZone: 'privatelink.monitor.azure.com',
      verdict: 'ok',
      ...over,
    }) as NetCheckRecord

  it('a record that does not resolve at all lands in the ticket, not the all-clear', () => {
    const report = buildItReport(
      [monitor({ dnsError: 'ENOTFOUND', verdict: 'dns-fail' })],
      'vnet-test',
    )
    expect(report).not.toContain('every privatelink zone resolves')
    expect(report).toContain('privatelink.monitor.azure.com')
    expect(report).toContain('(none)')
  })

  it('a record answering PUBLICLY still lands in the ticket', () => {
    const report = buildItReport(
      [monitor({ addresses: ['20.1.2.3'], verdict: 'dns-public-zone-not-linked' })],
      'vnet-test',
    )
    expect(report).not.toContain('every privatelink zone resolves')
    expect(report).toContain('20.1.2.3')
  })

  it('the all-clear says what it proved, and states what it did NOT', () => {
    const report = buildItReport(
      [monitor({ addresses: ['10.80.141.20'], resolvesPrivate: true })],
      'vnet-test',
    )
    expect(report).toContain('every privatelink zone resolves')
    expect(report).toContain('does not prove')
  })

  it('a deliberately not-wired service never reaches an IT ticket', () => {
    const report = buildItReport(
      [
        monitor({ addresses: ['10.80.141.20'], resolvesPrivate: true }),
        { ...base, service: 'redis', expectedZone: 'privatelink.redis.cache.windows.net', dnsError: 'ENOTFOUND', verdict: 'not-wired' } as NetCheckRecord,
      ],
      'vnet-test',
    )
    expect(report).toContain('every privatelink zone resolves')
    expect(report).not.toContain('redis')
  })
})

describe('monitorTargets — probe what proves linkage, dial what we call', () => {
  const WSID = '00096876-5856-4b19-b1e5-cf6b672c5b9d'

  it('never probes the Log Analytics agent endpoint', () => {
    const hosts = monitorTargets(WSID).map((t) => t.host)
    expect(hosts.some((h) => h.includes('agentsvc'))).toBe(false)
  })

  it('dials exactly one host — the address the LA query path resolves to', () => {
    const dialled = monitorTargets(WSID).filter((t) => t.dial).map((t) => t.host)
    expect(dialled).toEqual(['api.monitor.azure.com'])
  })

  it('still covers every AMPLS zone, so linkage evidence is unchanged', () => {
    const zones = new Set(monitorTargets(WSID).map((t) => t.zone))
    expect([...zones].sort()).toEqual([
      'privatelink.blob.core.windows.net',
      'privatelink.monitor.azure.com',
      'privatelink.ods.opinsights.azure.com',
      'privatelink.oms.opinsights.azure.com',
    ])
  })

  it('probes nothing without a workspace id', () => {
    expect(monitorTargets('')).toEqual([])
  })

  it('a private answer we did not dial is dns-only, never ok', () => {
    expect(
      classify({ ...base, service: 'snapshot.monitor.azure.com', resolvesPrivate: true, addresses: ['10.80.141.31'], reachable: null }),
    ).toBe('dns-only')
  })

  it('a dialled host that times out is still unreachable — the exemption is not a blanket', () => {
    expect(
      classify({ ...base, service: 'api.monitor.azure.com', resolvesPrivate: true, addresses: ['10.80.141.26'], reachable: false }),
    ).toBe('unreachable')
  })
})
