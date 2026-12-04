// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ROOT = resolve(__dirname, '../../..')

const STUB = `#!/usr/bin/env bash
case "$*" in
  *provision-app-role.ts*)
    if [ "\${STUB_PROVISION_SIGNAL:-}" = "1" ]; then
      kill -KILL $$
      sleep 30
    fi
    exit "\${STUB_PROVISION_RC:-0}" ;;
  *cutover-rls-sweep.ts*)
    if [ "\${STUB_SWEEP_SIGNAL:-}" = "1" ]; then
      kill -KILL $$
      sleep 30
    fi
    exit "\${STUB_SWEEP_RC:-0}" ;;
  *assert-runtime-rls-safe.ts*)
    echo "STUB-GATE-RAN"
    exit "\${STUB_GATE_RC:-0}" ;;
  *index.mjs*)             echo "STUB-SERVER-STARTED owner-url=\${DATABASE_URL:-unset}"; exit 0 ;;
  *)                       exit 0 ;;
esac
`

let stubDir = ''

beforeAll(async () => {
  stubDir = await mkdtemp(join(tmpdir(), 'ts-entrypoint-'))
  const bin = join(stubDir, 'node')
  await writeFile(bin, STUB)
  await chmod(bin, 0o755)
})

afterAll(async () => {
  if (stubDir) await rm(stubDir, { recursive: true, force: true })
})

async function runEntrypoint(extra: Record<string, string>): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await exec('bash', ['entrypoint.sh'], {
      cwd: ROOT,
      env: {
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        HOME: process.env.HOME ?? '',
        DATABASE_URL: 'postgresql://stub/stub',
        ...extra,
      },
      timeout: 30_000,
    })
    return { code: 0, out: `${stdout}${stderr}` }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return { code: typeof e.code === 'number' ? e.code : 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

describe('entrypoint.sh and the app-role provisioning exit code', () => {
  it('exit 0: boot continues, no complaint', async () => {
    const r = await runEntrypoint({ STUB_PROVISION_RC: '0' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('STUB-SERVER-STARTED')
    expect(r.out).not.toContain('aborting boot')
  })

  it('exit 1 (the step did not finish): boot continues, and says so', async () => {
    const r = await runEntrypoint({ STUB_PROVISION_RC: '1' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('non-fatal')
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })

  it('exit 3 (the runtime credential is broken): boot ABORTS', async () => {
    const r = await runEntrypoint({ STUB_PROVISION_RC: '3' })
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toContain('credential that is broken')
    expect(r.out).toContain('aborting boot')
    expect(r.out, 'the server must never start after a 3').not.toContain('STUB-SERVER-STARTED')
  })

  it('exit 2 is undefined now: with provisioning requested it aborts as an unknown code', async () => {
    const r = await runEntrypoint({ STUB_PROVISION_RC: '2', TOKENSCOPE_PROVISION_APP_ROLE: 'true' })
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toContain('UNDEFINED code 2')
    expect(r.out, 'the shell must not still be claiming a verification story').not.toContain('COULD NOT VERIFY')
    expect(r.out).not.toContain('STUB-SERVER-STARTED')
  })

  it('a SIGKILLed child while provisioning was REQUESTED: boot ABORTS and says the code is undefined', async () => {
    const r = await runEntrypoint({ STUB_PROVISION_SIGNAL: '1', TOKENSCOPE_PROVISION_APP_ROLE: 'true' })
    expect(r.code, r.out).not.toBe(0)
    expect(r.out, 'the shell must name the code it could not interpret').toContain('UNDEFINED code 137')
    expect(r.out).toContain('aborting boot')
    expect(r.out, 'it must NOT claim the transaction rolled back').not.toContain('nothing committed (non-fatal)')
    expect(r.out, 'the server must never start after an undefined code').not.toContain('STUB-SERVER-STARTED')
  })

  it('a SIGKILLed child while provisioning was NOT requested: boot continues', async () => {
    const r = await runEntrypoint({ STUB_PROVISION_SIGNAL: '1' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('unexpected code 137')
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })
})

describe('entrypoint.sh and the RLS cutover sweep exit code', () => {
  it('runs the sweep as its own step, after provisioning', () => {
    const sh = readFileSync(resolve(ROOT, 'entrypoint.sh'), 'utf8')
    const provisionAt = sh.indexOf('tsx drizzle/provision-app-role.ts')
    const sweepAt = sh.indexOf('tsx drizzle/cutover-rls-sweep.ts')
    expect(provisionAt, 'provisioning still runs').toBeGreaterThan(-1)
    expect(sweepAt, 'the sweep is a step of its own, not a branch inside provisioning').toBeGreaterThan(provisionAt)
  })

  it('exit 0: boot continues', async () => {
    const r = await runEntrypoint({ STUB_SWEEP_RC: '0' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })

  it('exit 1 (the sweep did not finish): boot continues, and says so', async () => {
    const r = await runEntrypoint({ STUB_SWEEP_RC: '1' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('RLS cutover sweep did not finish')
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })

  it('exit 5 (the ledger may be stamped): boot continues, and does NOT claim a retry', async () => {
    const r = await runEntrypoint({ STUB_SWEEP_RC: '5', TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('THE LEDGER MAY BE STAMPED')
    expect(r.out, 'the operator must be told not to expect the retry').toContain('Do NOT assume')
    expect(r.out, 'and what actually resolves it').toContain('RLS_CUTOVER_SWEEP_VERSION')
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })

  it('the exit-5 branch does not make the retry claim that only exit 1 earns', () => {
    const sh = readFileSync(resolve(ROOT, 'entrypoint.sh'), 'utf8')
    const five = sh.slice(sh.indexOf('    5)'), sh.indexOf('    4)'))
    expect(five, 'and it must actively warn against the assumption').toMatch(
      /Do NOT assume the next boot retries/i,
    )
    const withoutDenial = five.replace(/Do NOT assume the next boot retries/gi, '')
    expect(
      withoutDenial,
      'the committed-or-unknown branch must never assert that the next boot retries',
    ).not.toMatch(/the next boot retries/i)
  })

  it('exit 4 (a bootstrap table is FORCEd): boot continues, but the refusal is unmissable', async () => {
    const r = await runEntrypoint({ STUB_SWEEP_RC: '4', TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('REFUSED')
    expect(r.out, 'it must say nothing was changed, or an operator assumes a partial sweep').toContain(
      'Nothing was changed and nothing was stamped',
    )
    expect(r.out, 'and that the cutover is blocked until a human answers it').toContain('CANNOT proceed')
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })

  it('does not run the gate at all when the runtime is not bound to the app role', async () => {
    const r = await runEntrypoint({})
    expect(r.code, r.out).toBe(0)
    expect(r.out, 'an unrelated deploy must not pay for this step').not.toContain('STUB-GATE-RAN')
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })

  it('runs the gate when TOKENSCOPE_APP_DATABASE_URL is set, before the server', async () => {
    const r = await runEntrypoint({ TOKENSCOPE_APP_DATABASE_URL: 'postgresql://stub/app' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('STUB-GATE-RAN')
    expect(
      r.out.indexOf('STUB-GATE-RAN'),
      'the gate is pointless after the server has already bound',
    ).toBeLessThan(r.out.indexOf('STUB-SERVER-STARTED'))
  })

  it('once bound to the app role, the server starts WITHOUT the owner DATABASE_URL in its environment', async () => {
    const r = await runEntrypoint({ TOKENSCOPE_APP_DATABASE_URL: 'postgresql://stub/app' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('STUB-SERVER-STARTED owner-url=unset')
  })

  it('not bound to the app role, the server keeps DATABASE_URL — it is the runtime credential', async () => {
    const r = await runEntrypoint({})
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('STUB-SERVER-STARTED owner-url=postgresql://stub/stub')
  })

  it('a REFUSING gate ABORTS the boot — the server must never start unsafely bound', async () => {
    const r = await runEntrypoint({ TOKENSCOPE_APP_DATABASE_URL: 'postgresql://stub/app', STUB_GATE_RC: '6' })
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toContain('REFUSING TO START')
    expect(
      r.out,
      'booting here stops the emit fleet behind a green deploy — the whole reason the gate is fatal',
    ).not.toContain('STUB-SERVER-STARTED')
  })

  it('a SIGKILLed sweep while it was REQUESTED: boot ABORTS on the undefined code', async () => {
    const r = await runEntrypoint({ STUB_SWEEP_SIGNAL: '1', TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toContain('UNDEFINED code 137')
    expect(r.out).toContain('aborting boot')
    expect(r.out, 'the server must never start after an undefined code').not.toContain('STUB-SERVER-STARTED')
  })

  it('a SIGKILLed sweep while it was NOT requested: boot continues', async () => {
    const r = await runEntrypoint({ STUB_SWEEP_SIGNAL: '1' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('unexpected code 137')
    expect(r.out).toContain('STUB-SERVER-STARTED')
  })
})
