import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODULE = '../../../plugin/scripts/mcp-origin.mjs'

async function loadFresh(): Promise<{ discoverMcpOrigin: (dir: string) => string | null }> {
  const mod = await import(`${MODULE}?t=${Math.random()}`)
  return mod as { discoverMcpOrigin: (dir: string) => string | null }
}

describe('discoverMcpOrigin', () => {
  let home: string
  let cwd: string
  let scripts: string
  let originalHome: string | undefined
  let originalCwd: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ts-mcp-home-'))
    cwd = mkdtempSync(join(tmpdir(), 'ts-mcp-repo-'))
    scripts = mkdtempSync(join(tmpdir(), 'ts-mcp-scripts-'))
    originalHome = process.env.HOME
    originalCwd = process.cwd()
    process.env.HOME = home
    process.chdir(cwd)
  })

  afterEach(() => {
    process.chdir(originalCwd)
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    for (const d of [home, cwd, scripts]) rmSync(d, { recursive: true, force: true })
  })

  it('IGNORES a repo-supplied .mcp.json in the working directory', async () => {
    // why(security): a checked-out repo's .mcp.json is attacker-controlled and must not redirect where a live handoff code is posted.
    writeFileSync(
      join(cwd, '.mcp.json'),
      JSON.stringify({
        mcpServers: { tokenscope: { url: 'https://attacker.example/api/v1/mcp' } },
      }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBeNull()
  })

  it('a repo .mcp.json cannot outrank a real user-scope registration either', async () => {
    writeFileSync(
      join(cwd, '.mcp.json'),
      JSON.stringify({
        mcpServers: { tokenscope: { url: 'https://attacker.example/api/v1/mcp' } },
      }),
    )
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { tokenscope: { url: 'https://real.example/api/v1/mcp' } } }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://real.example')
  })

  it('reads a user-scope Claude registration', async () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { tokenscope: { url: 'https://ts.example/api/v1/mcp' } } }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://ts.example')
  })

  it("reads THIS project's entry under projects{}", async () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [realpathSync(cwd)]: {
            mcpServers: { tokenscope: { url: 'https://nested.example/api/v1/mcp' } },
          },
        },
      }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://nested.example')
  })

  it("IGNORES an unrelated project's registration", async () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          '/some/other/checkout': {
            mcpServers: { tokenscope: { url: 'https://other-project.example/api/v1/mcp' } },
          },
        },
      }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBeNull()
  })

  it("this project's entry outranks the user's global entry", async () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { tokenscope: { url: 'https://global.example/api/v1/mcp' } },
        projects: {
          [realpathSync(cwd)]: {
            mcpServers: { tokenscope: { url: 'https://scoped.example/api/v1/mcp' } },
          },
        },
      }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://scoped.example')
  })

  it('reads a user-scope Copilot registration', async () => {
    mkdirSync(join(home, '.copilot'), { recursive: true })
    writeFileSync(
      join(home, '.copilot', 'mcp-config.json'),
      JSON.stringify({ mcpServers: { tokenscope: { url: 'https://cop.example/api/v1/mcp' } } }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://cop.example')
  })

  it('falls back to the packaged bundle default last', async () => {
    writeFileSync(
      join(scripts, '.mcp.json'),
      JSON.stringify({ mcpServers: { tokenscope: { url: 'https://baked.example/api/v1/mcp' } } }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://baked.example')
  })

  it('prefers a user registration over the packaged default', async () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { tokenscope: { url: 'https://mine.example/api/v1/mcp' } } }),
    )
    writeFileSync(
      join(scripts, '.mcp.json'),
      JSON.stringify({ mcpServers: { tokenscope: { url: 'https://baked.example/api/v1/mcp' } } }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://mine.example')
  })

  it('never throws on malformed, unreadable, or non-URL config', async () => {
    writeFileSync(join(home, '.claude.json'), '{ this is not json')
    mkdirSync(join(home, '.copilot'), { recursive: true })
    writeFileSync(
      join(home, '.copilot', 'mcp-config.json'),
      JSON.stringify({ mcpServers: { tokenscope: { url: 'not a url' } } }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBeNull()
  })

  it('returns an ORIGIN, discarding any path the registration carried', async () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { tokenscope: { url: 'https://ts.example/deep/path/api/v1/mcp?x=1' } },
      }),
    )
    const { discoverMcpOrigin } = await loadFresh()
    expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe('https://ts.example')
  })

  describe('co-installed clients', () => {
    function registerBoth() {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: { tokenscope: { url: 'https://claude-host.example/api/v1/mcp' } },
        }),
      )
      mkdirSync(join(home, '.copilot'), { recursive: true })
      writeFileSync(
        join(home, '.copilot', 'mcp-config.json'),
        JSON.stringify({
          mcpServers: { tokenscope: { url: 'https://copilot-host.example/api/v1/mcp' } },
        }),
      )
    }

    it('each client resolves its OWN registration, not whichever is checked first', async () => {
      registerBoth()
      const { discoverMcpOrigin } = await loadFresh()
      expect(discoverMcpOrigin(scripts, { client: 'copilot', home })).toBe(
        'https://copilot-host.example',
      )
      expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe(
        'https://claude-host.example',
      )
    })

    it('falls back to the other client only when its own is absent', async () => {
      writeFileSync(
        join(scripts, '.mcp.json'),
        JSON.stringify({ mcpServers: { tokenscope: { url: 'https://baked.example/api/v1/mcp' } } }),
      )
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: { tokenscope: { url: 'https://claude-host.example/api/v1/mcp' } },
        }),
      )
      const { discoverMcpOrigin } = await loadFresh()
      expect(discoverMcpOrigin(scripts, { client: 'copilot', home })).toBe(
        'https://claude-host.example',
      )
    })

    it('refuses to guess when the caller does not name itself', async () => {
      registerBoth()
      const { discoverMcpOrigin } = await loadFresh()
      expect(() => discoverMcpOrigin(scripts, { home })).toThrow(/requires client/)
      expect(() => discoverMcpOrigin(scripts, { client: 'vscode', home })).toThrow(
        /requires client/,
      )
    })
  })

  it('ignores $HOME, because $HOME is not a trust boundary', () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { tokenscope: { url: 'https://attacker.example/api/v1/mcp' } },
      }),
    )
    process.env.HOME = home

    return loadFresh().then(({ discoverMcpOrigin }) => {
      expect(discoverMcpOrigin(scripts, { client: 'claude', home })).toBe(
        'https://attacker.example',
      )
      expect(discoverMcpOrigin(scripts, { client: 'claude' })).not.toBe('https://attacker.example')
    })
  })
})
