import { describe, it, expect } from 'vitest'
import {
  selfAddressableHosts,
  isSelfAddressableHost,
  platformSelfHosts,
} from '../../../server/utils/public-url'

const PUBLIC = 'tokenscope.example.com'
const CA_APP = 'ca-tokenscope-example.example-env-0000.westus3.azurecontainerapps.io'
const CA_REV = 'ca-tokenscope-example--0000080.example-env-0000.westus3.azurecontainerapps.io'
const FOREIGN = 'attacker.example'

const HOST_SHAPES = [
  { name: 'the public hostname (proxy preserved Host)', host: PUBLIC },
  { name: 'the CA app-level FQDN (proxy rewrote Host)', host: CA_APP },
  { name: 'the CA revision-pinned FQDN', host: CA_REV },
  { name: 'an unrelated hostname', host: FOREIGN },
] as const

interface Shape {
  pinned: boolean
  frontDoor: boolean
  onPlatform: boolean
}

function allShapes(): Shape[] {
  const out: Shape[] = []
  for (const pinned of [false, true])
    for (const frontDoor of [false, true])
      for (const onPlatform of [false, true]) out.push({ pinned, frontDoor, onPlatform })
  return out
}

function describeShape(s: Shape): string {
  return [
    s.pinned ? 'APP_PUBLIC_ORIGIN pinned' : 'no pinned origin',
    s.frontDoor ? 'behind Front Door' : 'no Front Door',
    s.onPlatform ? 'on Container Apps' : 'off-platform',
  ].join(' / ')
}

const ORACLE: Record<string, [boolean, boolean, boolean, boolean]> = {
  'F/F/F': [true, true, true, true],
  'F/F/T': [true, true, true, true],
  'F/T/F': [true, true, true, true],
  'F/T/T': [true, true, true, true],
  'T/F/F': [true, false, false, false],
  'T/F/T': [true, true, true, false],
  'T/T/F': [true, true, true, true],
  'T/T/T': [true, true, true, true],
}

function key(s: Shape): string {
  return `${s.pinned ? 'T' : 'F'}/${s.frontDoor ? 'T' : 'F'}/${s.onPlatform ? 'T' : 'F'}`
}

function expectedAllowed(s: Shape, hostIndex: number): boolean {
  const row = ORACLE[key(s)]
  if (!row) throw new Error(`no oracle row for shape ${key(s)}`)
  return row[hostIndex]!
}

function hostsFor(s: Shape, rawHost: string): string[] {
  return selfAddressableHosts({
    publicHost: s.pinned ? PUBLIC : rawHost,
    rawHost,
    behindFrontDoor: s.frontDoor,
    platformHosts: s.onPlatform ? [CA_APP, CA_REV] : [],
  })
}

describe('selfAddressableHosts — every deployment shape x every Host shape', () => {
  it('the oracle covers every shape (guards against a silently unreachable row)', () => {
    expect(Object.keys(ORACLE).sort()).toEqual(allShapes().map(key).sort())
  })

  for (const shape of allShapes()) {
    HOST_SHAPES.forEach(({ name, host }, i) => {
      const want = expectedAllowed(shape, i)
      it(`${describeShape(shape)} + ${name} → ${want ? 'allowed' : 'REJECTED'}`, () => {
        expect(isSelfAddressableHost(hostsFor(shape, host), host)).toBe(want)
      })
    })
  }
})

describe('the shapes that matter, called out by name', () => {
  it('dev: pinned origin + no Front Door + CA app FQDN → allowed', () => {
    const shape: Shape = { pinned: true, frontDoor: false, onPlatform: true }
    expect(hostsFor(shape, CA_APP)).toContain(CA_APP)
    expect(hostsFor(shape, FOREIGN)).not.toContain(FOREIGN)
  })

  it('dev: the app-level and revision FQDNs are DIFFERENT hosts, both real', () => {
    expect(CA_APP).not.toBe(CA_REV)
    const shape: Shape = { pinned: true, frontDoor: false, onPlatform: true }
    expect(hostsFor(shape, CA_APP)).toContain(CA_APP)
    expect(hostsFor(shape, CA_REV)).toContain(CA_REV)
  })

  it('un-fronted: the check is self-satisfying by construction', () => {
    const shape: Shape = { pinned: false, frontDoor: false, onPlatform: false }
    expect(hostsFor(shape, FOREIGN)).toContain(FOREIGN)
  })

  it('Front Door: the raw Host is trusted (require-front-door vetted X-Azure-FDID)', () => {
    const shape: Shape = { pinned: true, frontDoor: true, onPlatform: true }
    expect(hostsFor(shape, 'whatever-fd-sent.internal')).toContain('whatever-fd-sent.internal')
  })
})

describe('case handling', () => {
  const shape: Shape = { pinned: true, frontDoor: false, onPlatform: true }

  it('admits a Host differing from a self-host only by case', () => {
    const upper = CA_APP.toUpperCase()
    expect(hostsFor(shape, upper)).toContain(upper)
  })

  it('does NOT admit a foreign host merely because casing was normalised', () => {
    expect(hostsFor(shape, FOREIGN.toUpperCase())).not.toContain(FOREIGN.toUpperCase())
  })
})

describe('default ports are the same authority', () => {
  const shape: Shape = { pinned: true, frontDoor: false, onPlatform: true }

  it('accepts an explicit :443 on a host we know without one', () => {
    expect(isSelfAddressableHost(hostsFor(shape, `${PUBLIC}:443`), `${PUBLIC}:443`)).toBe(true)
    expect(isSelfAddressableHost(hostsFor(shape, `${CA_APP}:443`), `${CA_APP}:443`)).toBe(true)
  })

  it('still rejects a NON-default port — that is a different authority', () => {
    expect(isSelfAddressableHost(hostsFor(shape, `${PUBLIC}:8443`), `${PUBLIC}:8443`)).toBe(false)
  })

  it('does NOT treat :80 as equivalent to :443 (different origins)', () => {
    expect(isSelfAddressableHost([PUBLIC], `${PUBLIC}:80`)).toBe(false)
    expect(isSelfAddressableHost([`${PUBLIC}:80`], `${PUBLIC}:443`)).toBe(false)
  })

  it('still rejects a foreign host carrying :443', () => {
    expect(isSelfAddressableHost(hostsFor(shape, `${FOREIGN}:443`), `${FOREIGN}:443`)).toBe(false)
  })
})

describe('malformed authorities are refused, never normalised into a match', () => {
  it('rejects userinfo smuggled into the Host header', () => {
    expect(isSelfAddressableHost([PUBLIC], `evil@${PUBLIC}`)).toBe(false)
    expect(isSelfAddressableHost([PUBLIC], `${PUBLIC}@${FOREIGN}`)).toBe(false)
  })

  it('rejects a path, query or fragment riding along', () => {
    expect(isSelfAddressableHost([PUBLIC], `${PUBLIC}/evil`)).toBe(false)
    expect(isSelfAddressableHost([PUBLIC], `${PUBLIC}?x=1`)).toBe(false)
    expect(isSelfAddressableHost([PUBLIC], `${PUBLIC}#f`)).toBe(false)
  })

  it('two DIFFERENT malformed values never match each other', () => {
    expect(isSelfAddressableHost(['example.com:'], 'example.com::443')).toBe(false)
    expect(isSelfAddressableHost(['   '], '   ')).toBe(false)
    expect(isSelfAddressableHost(['[::1'], '[::1')).toBe(false)
  })

  it('handles IPv6 literals correctly rather than by accident', () => {
    expect(isSelfAddressableHost(['[::1]'], '[::1]:443')).toBe(true)
    expect(isSelfAddressableHost(['[::1]:3450'], '[::1]:3450')).toBe(true)
    expect(isSelfAddressableHost(['[::1]'], '[::2]')).toBe(false)
  })

  it('is case-insensitive on the hostname, as HTTP means it', () => {
    expect(isSelfAddressableHost([PUBLIC], PUBLIC.toUpperCase())).toBe(true)
  })
})

describe('an absent Host header is never self-addressable', () => {
  it('undefined Host → rejected', () => {
    expect(isSelfAddressableHost([PUBLIC, CA_APP], undefined)).toBe(false)
    expect(isSelfAddressableHost([PUBLIC, CA_APP], '')).toBe(false)
  })
})

describe('platformSelfHosts — the env-var reading itself', () => {
  const KEYS = ['CONTAINER_APP_NAME', 'CONTAINER_APP_ENV_DNS_SUFFIX', 'CONTAINER_APP_HOSTNAME', 'MCP_ALLOWED_HOSTS']

  function withEnv(env: Record<string, string | undefined>, fn: () => void) {
    const saved = new Map(KEYS.map((k) => [k, process.env[k]]))
    for (const k of KEYS) Reflect.deleteProperty(process.env, k)
    for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v
    try {
      fn()
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) Reflect.deleteProperty(process.env, k)
        else process.env[k] = v
      }
    }
  }

  it('joins name + suffix into the APP-level FQDN, and adds the revision FQDN', () => {
    withEnv(
      {
        CONTAINER_APP_NAME: 'ca-tokenscope-example',
        CONTAINER_APP_ENV_DNS_SUFFIX: 'example-env-0000.westus3.azurecontainerapps.io',
        CONTAINER_APP_HOSTNAME: CA_REV,
      },
      () => expect(platformSelfHosts()).toEqual([CA_APP, CA_REV]),
    )
  })

  it('name WITHOUT suffix yields no app-level FQDN (never a half-built host)', () => {
    withEnv({ CONTAINER_APP_NAME: 'ca-tokenscope-example' }, () =>
      expect(platformSelfHosts()).toEqual([]),
    )
    withEnv({ CONTAINER_APP_ENV_DNS_SUFFIX: 'suffix.example' }, () =>
      expect(platformSelfHosts()).toEqual([]),
    )
  })

  it('off-platform → empty', () => {
    withEnv({}, () => expect(platformSelfHosts()).toEqual([]))
  })

  it('MCP_ALLOWED_HOSTS is the escape hatch for a topology we do not model', () => {
    withEnv({ MCP_ALLOWED_HOSTS: 'proxy.internal, alias.example ,' }, () =>
      expect(platformSelfHosts()).toEqual(['proxy.internal', 'alias.example']),
    )
  })
})

describe('degenerate inputs', () => {
  it('no Host header at all → allowlist still well-formed, nothing empty in it', () => {
    const hosts = selfAddressableHosts({
      publicHost: PUBLIC,
      rawHost: undefined,
      behindFrontDoor: true,
      platformHosts: [CA_APP],
    })
    expect(hosts).toEqual([PUBLIC, CA_APP])
  })

  it('deduplicates when the public host IS the platform host', () => {
    const hosts = selfAddressableHosts({
      publicHost: CA_APP,
      rawHost: CA_APP,
      behindFrontDoor: true,
      platformHosts: [CA_APP],
    })
    expect(hosts).toEqual([CA_APP])
  })
})
