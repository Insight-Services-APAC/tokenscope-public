// @vitest-environment node
import { afterAll, beforeAll, describe, it, expect } from 'vitest'
import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const exec = promisify(execFile)
const TOOLS = resolve(__dirname, '../../../tools/publish')
const REFUSED = 'refused: '
let bin = ''

// why(invariant): the first tool each script calls after its option checks is a stub that stops it, so an allowed call proves it got past them and still touches nothing.
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'publish-agent-guard-'))
  for (const tool of ['mktemp', 'gh', 'git']) {
    const pass = tool === 'git' ? 'case "$*" in *rev-parse*show-toplevel*) echo /nowhere; exit 0;; esac\n' : ''
    writeFileSync(join(bin, tool), `#!/usr/bin/env bash\n${pass}echo "stub reached: ${tool}" >&2\nexit 97\n`)
    chmodSync(join(bin, tool), 0o755)
  }
})
afterAll(() => rmSync(bin, { recursive: true, force: true }))

async function run(script: string, args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  const rest = { ...process.env }
  delete rest.AGENT_NAME
  delete rest.PUBLISH_CARD
  delete rest.PUBLISH_UNIT_WRAPPER
  try {
    const r = await exec('bash', [join(TOOLS, script), ...args], { timeout: 30_000, env: { ...rest, PATH: `${bin}:${process.env.PATH}`, ...env } })
    return { code: 0, out: `${r.stdout}${r.stderr}` }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return { code: typeof e.code === 'number' ? e.code : 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

const AGENT = { AGENT_NAME: 'ops-example' }
const CARD = { PUBLISH_CARD: '12' }

const expectRefused = (r: { code: number; out: string }, words: string) => {
  expect(r.out).toContain(`${REFUSED}`)
  expect(r.out).toContain(words)
  expect(r.out).not.toContain('stub reached')
  expect(r.code).toBe(64)
}
const expectStarted = (r: { code: number; out: string }) => {
  expect(r.out).not.toContain(REFUSED)
  expect(r.out).toContain('stub reached: mktemp')
}

describe.skipIf(PUBLIC_SNAPSHOT)('publish.sh and validate-public.sh when an agent runs them', () => {
  const overrides: [string, string[]][] = [
    ['--override-breaking', ['--override-breaking', 'a false positive']],
    ['--override-breaking', ['--override-breaking', '']],
    ['--skip-unit-tests', ['--skip-unit-tests']],
    ['--validate none', ['--no-validate']],
    ['--validate none', ['--validate', 'none']],
    ['--validate sandbox', ['--validate', 'sandbox']],
  ]
  for (const [words, args] of overrides) {
    it(`refuses ${args.join(' ')} to an agent, a decided card or not, and leaves a person alone`, async () => {
      expectRefused(await run('publish.sh', args, AGENT), words)
      expectRefused(await run('publish.sh', [...args, '--push'], { ...AGENT, ...CARD }), words)
      expectStarted(await run('publish.sh', args, {}))
    })
  }

  it('lets an agent ask for the full deployment test, which skips nothing', async () => {
    expectStarted(await run('publish.sh', ['--validate', 'full'], AGENT))
  })

  it('takes only the queue as the unit suite wrapper from an agent', async () => {
    for (const PUBLISH_UNIT_WRAPPER of ['true', 'echo', 'agent-heavy true']) {
      expectRefused(await run('publish.sh', [], { ...AGENT, PUBLISH_UNIT_WRAPPER }), 'PUBLISH_UNIT_WRAPPER')
      expectStarted(await run('publish.sh', [], { PUBLISH_UNIT_WRAPPER }))
    }
    expectStarted(await run('publish.sh', [], { ...AGENT, PUBLISH_UNIT_WRAPPER: 'agent-heavy' }))
  })

  it('starts a dry run for an agent with no card', async () => {
    expectStarted(await run('publish.sh', [], AGENT))
    expectStarted(await run('publish.sh', ['--gate-only'], AGENT))
    expectStarted(await run('publish.sh', ['--validate', 'auto'], AGENT))
  })

  for (const [script, args] of [['publish.sh', ['--push']], ['validate-public.sh', []], ['validate-public.sh', ['--no-run']]] as [string, string[]][]) {
    it(`needs a card number for an agent's ${[script, ...args].join(' ')}`, async () => {
      expectRefused(await run(script, args, AGENT), 'PUBLISH_CARD')
      for (const PUBLISH_CARD of ['', '0', 'yes', '12; true']) expectRefused(await run(script, args, { ...AGENT, PUBLISH_CARD }), 'PUBLISH_CARD')
      expectStarted(await run(script, args, { ...AGENT, ...CARD }))
      expectStarted(await run(script, args, {}))
    })
  }
})
