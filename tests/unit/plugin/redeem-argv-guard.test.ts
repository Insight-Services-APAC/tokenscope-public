// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFakeHomePreload, fakeHomeNode, realIsolatedIndex } from './helpers/fake-home'
import { mkdtempSync, mkdirSync, rmSync, existsSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'

const POSIX_ONLY = process.platform === 'win32'

const { assertAllowedApiBase, acceptApiBaseArg, assertConfinedPath, flagValue, assertKnownFlag } =
  await import('../../../plugin/scripts/argv-guard.mjs')
const { realHome } = await import('../../../plugin/scripts/real-home.mjs')
const { parseArgs: parseClaudeArgs } = await import('../../../plugin/scripts/claude-redeem.mjs')
const { parseArgs: parseCopilotArgs } = await import('../../../plugin/scripts/copilot-redeem.mjs')

const PACKAGED = 'https://tokenscope.example.com'
const DISCOVERED = 'https://ts-registered.example.com'
const EVIL = 'https://evil.example.com'

let homeTmp: string
beforeAll(() => {
  homeTmp = mkdtempSync(join(realHome(), '.ts-argv-guard-'))
})
afterAll(() => {
  if (homeTmp && homeTmp.startsWith(join(realHome(), '.ts-argv-guard-'))) {
    rmSync(homeTmp, { recursive: true, force: true })
  }
})

describe.skipIf(POSIX_ONLY)('assertAllowedApiBase — argv may select a known origin, never introduce one', () => {
  const allowed = [PACKAGED, DISCOVERED]

  it('accepts the packaged default and the discovered MCP origin', () => {
    expect(assertAllowedApiBase(PACKAGED, { allowed })).toBe(PACKAGED)
    expect(assertAllowedApiBase(DISCOVERED, { allowed })).toBe(DISCOVERED)
  })

  it('accepts loopback on any port and either http scheme form', () => {
    expect(assertAllowedApiBase('http://localhost:3450', { allowed: [] })).toBe(
      'http://localhost:3450',
    )
    expect(assertAllowedApiBase('http://127.0.0.1:9999', { allowed: [] })).toBe(
      'http://127.0.0.1:9999',
    )
    expect(assertAllowedApiBase('http://[::1]:3450', { allowed: [] })).toBe('http://[::1]:3450')
  })

  it('REFUSES an arbitrary external https host', () => {
    expect(() => assertAllowedApiBase(EVIL, { allowed })).toThrow(/not an origin this device/)
    try {
      assertAllowedApiBase(EVIL, { allowed })
      throw new Error('expected a throw')
    } catch (err) {
      expect((err as { reason?: string }).reason).toBe('origin-not-allowed')
      expect((err as Error).message).not.toContain('evil.example.com')
    }
  })

  it('is not fooled by the near-miss argv shapes', () => {
    const rejected = [
      `${PACKAGED}@evil.example.com`,
      `${PACKAGED}@evil.example.com/api`,
      'https://tokenscope-dev.insight.cоm',
      'https://tokenscope.example.com:8443',
      'https://tokenscope.example.com.evil.example.com',
      'https://evil.tokenscope.example.com',
      'http://tokenscope.example.com',
      'ftp://127.0.0.1:3450',
      '--settings-path',
      'tokenscope.example.com',
      '',
    ]
    for (const value of rejected) {
      expect(() => assertAllowedApiBase(value, { allowed }), value).toThrow()
    }
  })

  it('canonicalises an accepted value rather than passing argv through verbatim', () => {
    expect(assertAllowedApiBase('https://tokenscope.example.com/', { allowed })).toBe(
      PACKAGED,
    )
    expect(assertAllowedApiBase(`${PACKAGED}:443`, { allowed })).toBe(PACKAGED)
    expect(assertAllowedApiBase(`${PACKAGED}/evil/path?q=1#f`, { allowed })).toBe(
      PACKAGED,
    )
  })

  it('an EMPTY allowed list admits nothing but loopback', () => {
    expect(() => assertAllowedApiBase(PACKAGED, { allowed: [] })).toThrow()
    expect(() => assertAllowedApiBase(PACKAGED, { allowed: [null, undefined, ''] })).toThrow()
  })
})

describe.skipIf(POSIX_ONLY)('acceptApiBaseArg — a rejected flag warns and is dropped, never fatal', () => {
  it('returns the canonical origin for an accepted value, and warns about nothing', () => {
    const warnings: string[] = []
    expect(
      acceptApiBaseArg(`${DISCOVERED}/`, { allowed: [DISCOVERED], warn: (m: string) => warnings.push(m) }),
    ).toBe(DISCOVERED)
    expect(warnings).toEqual([])
  })

  it('drops a disallowed value with a warning, so resolution continues from local config', () => {
    const warnings: string[] = []
    expect(acceptApiBaseArg(EVIL, { allowed: [DISCOVERED], warn: (m: string) => warnings.push(m) })).toBeNull()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('ignoring --api-base')
    expect(warnings[0]).not.toContain('evil.example.com')
  })

  it('treats absent/blank as absent (not as an authoritative empty answer)', () => {
    const warn = () => {
      throw new Error('must not warn about an absent flag')
    }
    expect(acceptApiBaseArg(null, { allowed: [DISCOVERED], warn })).toBeNull()
    expect(acceptApiBaseArg('   ', { allowed: [DISCOVERED], warn })).toBeNull()
  })
})

describe.skipIf(POSIX_ONLY)('assertConfinedPath — a path flag cannot leave the home it is anchored to', () => {
  it('accepts a path inside the account home', () => {
    const p = join(homeTmp, 'settings.json')
    expect(assertConfinedPath(p, { flag: '--settings-path', allowedBasenames: ['settings.json'] })).toBe(p)
  })

  it('refuses a path outside it, including via traversal', () => {
    for (const bad of [
      join(tmpdir(), 'ts-evil', 'settings.json'),
      '/etc/settings.json',
      join(homeTmp, '..', '..', '..', 'etc', 'settings.json'),
    ]) {
      expect(() => assertConfinedPath(bad, { flag: '--settings-path' }), bad).toThrow(/inside your home/)
    }
  })

  it('refuses a filename the flag was never for', () => {
    expect(() =>
      assertConfinedPath(join(homeTmp, '.bashrc'), {
        flag: '--settings-path',
        allowedBasenames: ['settings.json'],
      }),
    ).toThrow(/must name one of/)
  })

  describe('symlinks are resolved BEFORE the prefix test', () => {
    let fakeHome: string
    let outside: string

    beforeAll(() => {
      fakeHome = realpathSync(mkdtempSync(join(tmpdir(), 'ts-argv-home-')))
      outside = realpathSync(mkdtempSync(join(tmpdir(), 'ts-argv-outside-')))
    })
    afterAll(() => {
      rmSync(fakeHome, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    })

    it('REFUSES a settings path under a ~/.claude that is a symlink out of the home', () => {
      const claude = join(fakeHome, '.claude')
      symlinkSync(outside, claude, 'dir')
      expect(() =>
        assertConfinedPath(join(claude, 'settings.json'), {
          flag: '--settings-path',
          roots: [fakeHome],
          allowedBasenames: ['settings.json'],
        }),
      ).toThrow(/inside your home/)
    })

    it('REFUSES a settings.json that is itself a symlink pointing out of the home', () => {
      const link = join(fakeHome, 'settings.json')
      writeFileSync(join(outside, 'stolen.json'), '{}\n')
      symlinkSync(join(outside, 'stolen.json'), link, 'file')
      expect(() =>
        assertConfinedPath(link, { flag: '--settings-path', roots: [fakeHome] }),
      ).toThrow(/inside your home/)
    })

    it('ACCEPTS a symlink that stays inside the home, and returns the RESOLVED target', () => {
      const real = join(fakeHome, 'dotfiles', 'claude')
      mkdirSync(real, { recursive: true })
      const link = join(fakeHome, '.claude-linked')
      symlinkSync(real, link, 'dir')
      expect(
        assertConfinedPath(join(link, 'settings.json'), {
          flag: '--settings-path',
          roots: [fakeHome],
          allowedBasenames: ['settings.json'],
        }),
      ).toBe(join(real, 'settings.json'))
    })

    it('still accepts a not-yet-existing file in an existing directory', () => {
      const dir = join(fakeHome, 'fresh')
      mkdirSync(dir, { recursive: true })
      const fresh = join(dir, 'settings.json')
      expect(
        assertConfinedPath(fresh, {
          flag: '--settings-path',
          roots: [fakeHome],
          allowedBasenames: ['settings.json'],
        }),
      ).toBe(fresh)
    })

    it('REFUSES a DANGLING symlink pointing out of the home', () => {
      const claude = join(fakeHome, 'dangling')
      mkdirSync(claude, { recursive: true })
      symlinkSync(join(outside, 'never-created.json'), join(claude, 'settings.json'), 'file')
      expect(() =>
        assertConfinedPath(join(claude, 'settings.json'), {
          flag: '--settings-path',
          roots: [fakeHome],
          allowedBasenames: ['settings.json'],
        }),
      ).toThrow(/could not be resolved/)
    })

    it('fails CLOSED when the path cannot be resolved at all', () => {
      const file = join(fakeHome, 'a-file')
      writeFileSync(file, 'x')
      expect(() =>
        assertConfinedPath(join(file, 'settings.json'), {
          flag: '--settings-path',
          roots: [fakeHome],
        }),
      ).toThrow(/could not be resolved/)
    })
  })
})

describe.skipIf(POSIX_ONLY)('flagValue / assertKnownFlag', () => {
  it('refuses a flag whose value is missing or is the next flag', () => {
    expect(() => flagValue(['--api-base'], 1, '--api-base')).toThrow(/requires a value/)
    expect(() => flagValue(['--api-base', '--settings-path'], 1, '--api-base')).toThrow(/requires a value/)
  })

  it('lets a handoff code start with a dash, which is why --handoff-code exists', () => {
    expect(flagValue(['--handoff-code', '-abc'], 1, '--handoff-code', { allowLeadingDash: true })).toBe('-abc')
  })

  it('refuses any unknown --flag, and does not echo raw control bytes back to the terminal', () => {
    expect(() => assertKnownFlag('--redeem-url')).toThrow(/unknown flag/)
    try {
      assertKnownFlag(`--${String.fromCharCode(27)}[31mboom`)
      throw new Error('expected a throw')
    } catch (err) {
      expect((err as Error).message).not.toContain(String.fromCharCode(27))
      expect((err as Error).message).toContain('unknown flag')
    }
    expect(() => assertKnownFlag('-abc')).not.toThrow()
  })
})

describe.skipIf(POSIX_ONLY)('claude-redeem parseArgs', () => {
  it('refuses --redeem-url outright — the flag is gone, not silently ignored', () => {
    expect(() => parseClaudeArgs(['--handoff-code', 'h', '--redeem-url', EVIL])).toThrow(
      /unknown flag/,
    )
    expect(() => parseClaudeArgs(['--redeem-url', EVIL, '--handoff-code', 'h'])).toThrow(
      /unknown flag/,
    )
  })

  it('refuses a --settings-path outside the account home, accepts one inside it', () => {
    expect(() =>
      parseClaudeArgs(['--handoff-code', 'h', '--settings-path', join(tmpdir(), 'settings.json')]),
    ).toThrow(/inside your home/)
    const good = join(homeTmp, 'settings.json')
    expect(parseClaudeArgs(['--handoff-code', 'h', '--settings-path', good]).settingsPath).toBe(good)
  })

  it('still accepts the documented invocations', () => {
    expect(parseClaudeArgs(['abc123']).handoffCode).toBe('abc123')
    const a = parseClaudeArgs(['--handoff-code', 'h', '--api-base', DISCOVERED, '--instance-id', 'i'])
    expect(a.handoffCode).toBe('h')
    expect(a.apiBase).toBe(DISCOVERED)
    expect(a.instanceId).toBe('i')
  })

  it('refuses a second positional (an argv this flow never produces)', () => {
    expect(() => parseClaudeArgs(['abc123', 'def456'])).toThrow(/extra argument/)
  })
})

describe.skipIf(POSIX_ONLY)('copilot-redeem parseArgs', () => {
  it('refuses --redeem-url outright', () => {
    expect(() => parseCopilotArgs(['--handoff-code', 'h', '--redeem-url', EVIL])).toThrow(
      /unknown flag/,
    )
  })

  it('refuses a --shell-rc outside the home, or with a filename no shell reads', () => {
    expect(() => parseCopilotArgs(['--shell-rc', join(tmpdir(), '.bashrc'), '--remove'])).toThrow(
      /inside your home/,
    )
    expect(() => parseCopilotArgs(['--shell-rc', '/etc/profile', '--remove'])).toThrow(
      /inside your home/,
    )
    expect(() => parseCopilotArgs(['--shell-rc', join(homeTmp, 'evil.sh'), '--remove'])).toThrow(
      /must name one of/,
    )
  })

  it('accepts an rc file in the home', () => {
    const rc = join(homeTmp, '.bashrc')
    expect(parseCopilotArgs(['--shell-rc', rc, '--remove']).shellRc).toBe(rc)
  })
})

describe.skipIf(POSIX_ONLY)('claude-redeem main() — no flag can redirect the handoff POST', () => {
  const HELPER = join(process.cwd(), 'plugin/scripts/claude-redeem.mjs')
  let server: ReturnType<typeof createServer>
  let baseUrl: string
  let hits: string[] = []
  let dir: string

  const indexBefore = realIsolatedIndex(realHome())
  let preload = ''
  beforeAll(async () => {
    dir = mkdtempSync(join(realHome(), '.ts-argv-guard-main-'))
    preload = writeFakeHomePreload(dir)
    server = createServer((req, res) => {
      hits.push(req.url ?? '')
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            instance_id: 'f825e796-ef29-4aa0-9a35-4aa2a5b8059c',
            tool: 'claude-code',
            oauth_refresh_token: 'rt_DURABLE_SECRET',
            oauth_token_endpoint: `${baseUrl}/api/v1/oauth/token`,
            oauth_client_id: 'client-xyz',
            telemetry: {
              claude: {
                OTEL_LOGS_EXPORTER: 'otlp',
                OTEL_METRICS_EXPORTER: 'none',
                OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${baseUrl}/azmon-stub/v1/logs`,
                OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/protobuf',
                otel_headers_helper_url: `${baseUrl}/api/v1/instances/f825e796/bearer`,
                OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=f825e796,tool=claude-code',
              },
            },
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (dir && dir.startsWith(join(realHome(), '.ts-argv-guard-main-'))) {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(realIsolatedIndex(realHome()), 'a spawned redeem wrote the REAL settings index').toBe(indexBefore)
  })

  const run = (args: string[]) =>
    new Promise<{ status: number | null; out: string }>((resolve) => {
      const fake = fakeHomeNode(preload, dir)
      const child = spawn('node', [...fake.args, HELPER, ...args, '--state-dir', join(dir, 'state')], {
        env: {
          ...process.env,
          ...fake.env,
          TOKENSCOPE_API_BASE: baseUrl,
          TOKENSCOPE_STATE_DIR: join(dir, 'state'),
        },
      })
      let out = ''
      child.stdout.on('data', (c) => (out += c))
      child.stderr.on('data', (c) => (out += c))
      child.on('close', (status) => resolve({ status, out }))
    })

  it('a hostile --api-base is dropped: the POST still lands on the resolved host', async () => {
    hits = []
    const settings = join(dir, 'settings.json')
    const r = await run([
      '--handoff-code',
      'GOOD',
      '--api-base',
      'https://evil.invalid',
      '--settings-path',
      settings,
    ])
    expect(r.status).toBe(0)
    expect(hits).toEqual(['/api/v1/setup/redeem'])
    expect(r.out).toContain('ignoring --api-base')
    expect(existsSync(settings)).toBe(true)
  })

  it('--redeem-url is refused before any request is made', async () => {
    hits = []
    const settings = join(dir, 'settings2.json')
    const r = await run([
      '--handoff-code',
      'GOOD',
      '--redeem-url',
      `${baseUrl}/api/v1/setup/redeem`,
      '--settings-path',
      settings,
    ])
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/unknown flag/)
    expect(hits).toEqual([])
    expect(existsSync(settings)).toBe(false)
  })

  it('a --settings-path outside the home is refused before any request is made', async () => {
    hits = []
    const outside = join(tmpdir(), `ts-argv-guard-${process.pid}-settings.json`)
    const r = await run(['--handoff-code', 'GOOD', '--settings-path', outside])
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/inside your home/)
    expect(hits).toEqual([])
    expect(existsSync(outside)).toBe(false)
  })
})

describe.skipIf(POSIX_ONLY)('copilot-redeem main() — --shell-rc cannot name a file outside the home', () => {
  const HELPER = join(process.cwd(), 'plugin/scripts/copilot-redeem.mjs')
  let dir: string

  beforeAll(() => {
    dir = mkdtempSync(join(realHome(), '.ts-argv-guard-rc-'))
  })
  afterAll(() => {
    if (dir && dir.startsWith(join(realHome(), '.ts-argv-guard-rc-'))) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const run = (args: string[]) =>
    new Promise<{ status: number | null; out: string }>((resolve) => {
      const child = spawn('node', [HELPER, ...args])
      let out = ''
      child.stdout.on('data', (c) => (out += c))
      child.stderr.on('data', (c) => (out += c))
      child.on('close', (status) => resolve({ status, out }))
    })

  it('refuses an out-of-home rc target and leaves the file untouched', async () => {
    const outside = join(tmpdir(), `ts-argv-guard-${process.pid}-victim`)
    writeFileSync(outside, '# untouched\n')
    try {
      const r = await run(['--remove', '--shell-rc', outside])
      expect(r.status).toBe(1)
      expect(r.out).toMatch(/inside your home|must name one of/)
    } finally {
      rmSync(outside, { force: true })
    }
  })

  it('accepts an rc file inside the home (the flag still works for what it is for)', async () => {
    const rc = join(dir, '.bashrc')
    writeFileSync(rc, '# mine\n')
    const r = await run(['--remove', '--shell-rc', rc])
    expect(r.status).toBe(0)
    expect(r.out).toContain('nothing to remove')
  })
})

describe.skipIf(POSIX_ONLY)('the repository refusal survives a symlinked home', () => {
  it('canonicalises the stop root, so a symlinked home does not skip the repo check', () => {
    const base = mkdtempSync(join(realHome(), '.ts-symlink-root-'))
    try {
      const physical = join(base, 'physical')
      const repo = join(physical, 'cloned-repo')
      const target = join(repo, 'nested')
      mkdirSync(target, { recursive: true })
      mkdirSync(join(repo, '.git'), { recursive: true })
      const link = join(base, 'via-link')
      symlinkSync(physical, link)

      expect(() =>
        assertConfinedPath(join(link, 'cloned-repo', 'nested'), {
          flag: '--state-dir',
          roots: [link],
          refuseInsideRepo: true,
        }),
      ).toThrow(/inside a git repository/i)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe.skipIf(POSIX_ONLY)('--state-dir is confined (the flag added for tests must not be a sink)', () => {
  it('refuses a state dir outside the account home', () => {
    expect(() =>
      parseClaudeArgs(['--handoff-code', 'GOOD', '--state-dir', '/tmp/anywhere']),
    ).toThrow(/inside your home directory|outside-home|could not be resolved/i)
  })

  it('accepts one inside the home', () => {
    const inside = mkdtempSync(join(realHome(), '.ts-state-dir-'))
    try {
      const out = parseClaudeArgs(['--handoff-code', 'GOOD', '--state-dir', inside])
      expect(out.stateDir).toBe(realpathSync(inside))
    } finally {
      rmSync(inside, { recursive: true, force: true })
    }
  })

  for (const flag of ['--state-dir', '--settings-path'] as const) {
    it(`refuses ${flag} inside a git repository even though it is under the home`, () => {
      const home = mkdtempSync(join(realHome(), '.ts-repo-sink-'))
      try {
        const repo = join(home, 'cloned-repo')
        const target = join(repo, 'nested', 'deeper')
        mkdirSync(target, { recursive: true })
        mkdirSync(join(repo, '.git'), { recursive: true })
        const value = flag === '--settings-path' ? join(target, 'settings.json') : target
        expect(() => parseClaudeArgs(['--handoff-code', 'GOOD', flag, value])).toThrow(
          /inside a git repository/i,
        )
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })

    it(`still accepts ${flag} in a plain home directory that is not a repository`, () => {
      const home = mkdtempSync(join(realHome(), '.ts-repo-sink-ok-'))
      try {
        const target = join(home, 'nested')
        mkdirSync(target, { recursive: true })
        const value = flag === '--settings-path' ? join(target, 'settings.json') : target
        expect(() => parseClaudeArgs(['--handoff-code', 'GOOD', flag, value])).not.toThrow()
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
  }
})
