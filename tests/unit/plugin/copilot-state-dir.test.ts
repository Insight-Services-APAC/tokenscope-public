import { describe, it, expect, vi, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const POSIX_ONLY = process.platform === 'win32'

const { realHome } = await import('../../../plugin/scripts/real-home.mjs')

const ENV_KEYS = ['HOME', 'USERPROFILE', 'TOKENSCOPE_STATE_DIR'] as const

async function resolveAll(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  try {
    for (const k of ENV_KEYS) {
      const v = env[k]
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
    vi.resetModules()
    const forwarder = await import('../../../plugin/scripts/copilot-forwarder.mjs')
    const redeem = await import('../../../plugin/scripts/copilot-redeem.mjs')
    const enroll = await import('../../../copilot-plugin/scripts/enroll.mjs')
    const landed = await import('../../../copilot-plugin/scripts/landed-check.mjs')
    return {
      forwarder: forwarder.TOKENSCOPE_DIR as string,
      forwarderConfig: forwarder.CONFIG_PATH as string,
      redeem: redeem.TOKENSCOPE_DIR as string,
      enroll: enroll.stateDir() as string,
      landed: landed.stateDir() as string,
    }
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = saved[k] as string
    }
    vi.resetModules()
  }
}

const tmpDirs: string[] = []
function tmp(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop() as string, { recursive: true, force: true })
})

describe.skipIf(POSIX_ONLY)('the Copilot credential store resolves identically at every site', () => {
  it('with no pin: the forwarder opens exactly the file copilot-redeem writes', async () => {
    const moved = tmp('ts-moved-home-')
    const r = await resolveAll({ HOME: moved, USERPROFILE: moved })

    expect(r.forwarder).toBe(r.redeem)
    expect(r.forwarderConfig).toBe(join(r.redeem, 'config.copilot-cli.json'))
  })

  it('with no pin: enroll and landed-check agree with the forwarder too', async () => {
    const moved = tmp('ts-moved-home-')
    const r = await resolveAll({ HOME: moved, USERPROFILE: moved })

    expect(new Set([r.forwarder, r.redeem, r.enroll, r.landed]).size).toBe(1)
  })

  it('a moved $HOME moves NONE of them — the anchor is the passwd home', async () => {
    const moved = tmp('ts-moved-home-')
    const r = await resolveAll({ HOME: moved, USERPROFILE: moved })

    const expected = join(realHome(), '.tokenscope')
    for (const [site, dir] of Object.entries(r)) {
      if (site === 'forwarderConfig') continue
      expect(dir, `${site} followed a moved $HOME`).toBe(expected)
      expect(dir.startsWith(moved), `${site} landed under the moved $HOME`).toBe(false)
    }
  })

  it('an explicit TOKENSCOPE_STATE_DIR pin steers the whole emit path', async () => {
    const pin = tmp('ts-pinned-state-')
    const moved = tmp('ts-moved-home-')
    const r = await resolveAll({ HOME: moved, USERPROFILE: moved, TOKENSCOPE_STATE_DIR: pin })

    expect(r.forwarder).toBe(pin)
    expect(r.forwarderConfig).toBe(join(pin, 'config.copilot-cli.json'))
    expect(r.enroll).toBe(pin)
    expect(r.landed).toBe(pin)
  })

  it('a blank/whitespace pin is not a pin — it falls through to the passwd home', async () => {
    const r = await resolveAll({ TOKENSCOPE_STATE_DIR: '   ' })
    const expected = join(realHome(), '.tokenscope')

    expect(r.forwarder).toBe(expected)
    expect(r.enroll).toBe(expected)
    expect(r.landed).toBe(expected)
  })
})

describe.skipIf(POSIX_ONLY)('forwarder-lifecycle hook — the daemon log lands in the SAME state dir', () => {
  it("opens forwarder.log under the resolved state dir, not a $HOME-derived one", () => {
    const pin = tmp('ts-pinned-state-')
    const movedHome = tmp('ts-moved-home-')
    const projectDir = tmp('ts-lifecycle-proj-')
    const hookPath = join(process.cwd(), 'copilot-plugin/hooks/forwarder-lifecycle.mjs')

    const r = spawnSync(process.execPath, [hookPath, 'start'], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        TOKENSCOPE_STATE_DIR: pin,
        HOME: movedHome,
        USERPROFILE: movedHome,
        TOKENSCOPE_ENROLLMENT_SECRET: '',
        COPILOT_PROJECT_DIR: projectDir,
      },
    })

    expect(r.status).toBe(0)
    expect(existsSync(join(pin, 'forwarder.log'))).toBe(true)
    expect(existsSync(join(movedHome, '.tokenscope', 'forwarder.log'))).toBe(false)
  })
})

describe.skipIf(POSIX_ONLY)('enroll.stateDir — the injected home still wins, only the default moved', () => {
  it('honours an explicitly passed home (the test-injection seam)', async () => {
    const enroll = await import('../../../copilot-plugin/scripts/enroll.mjs')
    expect(enroll.stateDir({}, '/injected/home')).toBe(join('/injected/home', '.tokenscope'))
  })

  it('the env argument still outranks the injected home', async () => {
    const enroll = await import('../../../copilot-plugin/scripts/enroll.mjs')
    expect(enroll.stateDir({ TOKENSCOPE_STATE_DIR: '/pinned' }, '/injected/home')).toBe('/pinned')
  })
})
