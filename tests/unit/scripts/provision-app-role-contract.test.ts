// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const ROOT = resolve(__dirname, '../../..')

function readPresent(paths: readonly string[], min: number): Record<string, string> {
  const out: Record<string, string> = {}
  for (const p of paths) {
    const abs = resolve(ROOT, p)
    if (!PUBLIC_SNAPSHOT || existsSync(abs)) out[p] = readFileSync(abs, 'utf8')
  }
  expect(
    Object.keys(out).length,
    `only ${Object.keys(out).length} of ${paths.length} guarded files were found; this guard is degrading`,
  ).toBeGreaterThanOrEqual(min)
  return out
}
const script = readFileSync(resolve(ROOT, 'drizzle/provision-app-role.ts'), 'utf8')

describe('everything after the COMMIT is inside the post-commit guard', () => {
  it('opens the guard immediately after the commit, with nothing executable in between', () => {
    const commitAt = script.indexOf('const report = await commitProvisioning(')
    expect(commitAt, 'the commit call moved or was renamed — re-read main() before touching this test').toBeGreaterThan(
      -1,
    )
    const commitLineEnd = script.indexOf('\n', commitAt)
    const tryAt = script.indexOf('try {', commitLineEnd)
    expect(tryAt, 'no try after the commit at all').toBeGreaterThan(commitLineEnd)

    const between = script
      .slice(commitLineEnd, tryAt)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .trim()
    expect(
      between,
      'a statement between the COMMIT and the guard is reported as "nothing was committed", which boots',
    ).toBe('')
  })

  it('records the commit, reports and verifies inside that try', () => {
    const commitAt = script.indexOf('const report = await commitProvisioning(')
    const tryAt = script.indexOf('try {', script.indexOf('\n', commitAt))
    const catchAt = script.indexOf('} catch (err) {', tryAt)
    expect(catchAt).toBeGreaterThan(tryAt)

    const guarded = script.slice(tryAt, catchAt)
    expect(guarded.indexOf('progress.committed = true'), 'the commit must be recorded first').toBeGreaterThan(-1)
    expect(guarded.indexOf('progress.committed = true')).toBeLessThan(guarded.indexOf('reportProvisioning(report)'))
    expect(guarded).toContain('reportProvisioning(report)')
    expect(guarded).toContain('verify(sql, url, password, report)')
  })

  it('pins the exit code the shell reads, and no longer defines the rotation-era one', () => {
    expect(script).toContain('const EXIT_UNSAFE_TO_BOOT = 3')
    expect(script, 'exit 2 went out with rotate-on-every-boot').not.toContain('EXIT_COMMITTED_UNVERIFIED')
    expect(script).not.toContain('CommittedButUnverified')
  })

  it('no file in this contract claims that a boot never rotates', () => {
    const files = {
      'drizzle/provision-app-role.ts': script,
      ...readPresent(
        [
          'scripts/rls-roles.ts',
          'entrypoint.sh',
          'tests/unit/scripts/entrypoint-provision-exit-code.test.ts',
          'tests/unit/scripts/provision-app-role-contract.test.ts',
          'docs/design/rls-enforcement.md',
          'infra/main.bicep',
        ],
        5,
      ),
    }
    const falseAbsolute = /\bno boot (rotates|does that)|\bnothing rotates\b|boot no longer rotates/i
    for (const [name, src] of Object.entries(files)) {
      const offenders = src
        .split('\n')
        .map((line, i) => [i + 1, line] as const)
        .filter(([, line]) => falseAbsolute.test(line.replace(/"[^"]*"/g, '""')))
        .filter(([, line]) => !line.includes('const falseAbsolute'))
      expect(
        offenders.map(([n, l]) => `${name}:${n} ${l.trim()}`),
        `${name} states an absolute the code does not honour — TOKENSCOPE_ROTATE_APP_DB_PASSWORD=true rotates an existing role's password at boot`,
      ).toEqual([])
    }
  })

  it('contains no statement that can change RLS posture', () => {
    const rlsDdl = /ALTER TABLE[^\n]*ROW LEVEL SECURITY|DISABLE ROW LEVEL SECURITY|FORCE ROW LEVEL SECURITY/gi
    const hits = script
      .split('\n')
      .map((line, i) => [i + 1, line] as const)
      .filter(([, line]) => !/^\s*(\*|\/\*|\/\/)/.test(line))
      .filter(([, line]) => rlsDdl.test(line))
    expect(
      hits.map(([n, l]) => `${n}: ${l.trim()}`),
      'provisioning creates a role; the cutover sweep is drizzle/cutover-rls-sweep.ts and its own opt-in',
    ).toEqual([])
  })

  it('keeps no sweep ledger of its own, so no ledger here can authorise reverting a phase', () => {
    expect(script, 'the sweep ledger belongs to drizzle/cutover-rls-sweep.ts').not.toContain('seed_state')
    expect(script).not.toContain('RLS_CUTOVER_SWEEP_VERSION')
    expect(script).not.toContain('RLS_CUTOVER_SWEEP_SEED_NAME')
  })

  it('reports the RLS posture instead of failing verification on it', () => {
    const verifyBody = script.slice(
      script.indexOf('async function verify('),
      script.indexOf('const RECOVERY_TAKE_RUNTIME_OFF_THE_ROLE'),
    )
    expect(verifyBody, 'the read-back is still there — this is a report, not a removal').toContain('RLS posture NOTE')
    const postureAt = verifyBody.indexOf('const bootstrapStillEnabled')
    const afterPosture = verifyBody.slice(postureAt, verifyBody.indexOf('const configured = process.env'))
    expect(
      afterPosture,
      'a throw between the posture read and the credential probe is an assertion about state this step does not own',
    ).not.toContain('throw new Error')
  })

  it('has exactly two password statements, and the rotation one is behind the explicit flag', () => {
    const passwordStatements = [...script.matchAll(/ALTER ROLE %I PASSWORD %L/g)]
    expect(passwordStatements, 'one for CREATE, one for the deliberate rotation — no third path').toHaveLength(2)
    expect(script).toContain("process.env.TOKENSCOPE_ROTATE_APP_DB_PASSWORD === 'true'")
    const rotateBranch = script.slice(script.indexOf('if (rotate) {'), script.indexOf('if (cap.setRoleTo) await tx.unsafe'))
    expect(rotateBranch).toContain('ALTER ROLE %I PASSWORD %L')
  })

  it('the deadline rejects into the ordinary exit path rather than exiting from the timer', () => {
    const budgetBlock = script.slice(script.indexOf('const budget = new Promise'), script.indexOf('await Promise.race'))
    expect(budgetBlock, 'the deadline is a race the run loses, not an exit').toContain('reject(')
    expect(budgetBlock, 'exiting from the timer skips the credential classifier and the finally').not.toContain(
      'process.exit',
    )
    expect(script).toContain('await Promise.race([provisionRun(url, password, rotate), budget])')
  })

  it('has a third progress state for a transaction that was in flight', () => {
    expect(script).toContain('progress.txStarted = true')
    const progressBody = script.slice(script.indexOf('function progressLine('), script.indexOf('function abortReason('))
    expect(progressBody).toContain('progress.committed')
    expect(progressBody).toContain('progress.txStarted')
    expect(progressBody, 'the honest answer for the commit window').toContain('OUTCOME IS UNKNOWN')
    expect(progressBody.indexOf('progress.committed')).toBeLessThan(progressBody.indexOf('progress.txStarted'))
  })

  it('clears the in-flight flag as soon as the transaction settles, either way', () => {
    const body = script.slice(
      script.indexOf('async function commitProvisioning('),
      script.indexOf('function reportProvisioning('),
    )
    expect(body, 'set before the begin').toContain('progress.txStarted = true')
    expect(body, 'and cleared on rejection, because a rejection means ROLLBACK').toMatch(
      /catch \(err\) \{\s*progress\.txStarted = false/,
    )
    const guard = script.slice(script.indexOf('progress.committed = true'))
    expect(guard.indexOf('progress.txStarted = false')).toBeGreaterThan(-1)
    expect(guard.indexOf('progress.txStarted = false')).toBeLessThan(guard.indexOf('reportProvisioning(report)'))
  })

  it('decides abort-or-boot in one place, shared by the dormant and failure paths', () => {
    expect(script).toContain('function abortReason(')
    const callSites = [...script.matchAll(/abortReason\(cred\)/g)]
    expect(callSites.length, 'the dormant path and the failure path both ask it').toBe(2)
    const exits = [...script.matchAll(/process\.exit\(EXIT_UNSAFE_TO_BOOT\)/g)]
    expect(exits.length, 'and each one exits through the same code').toBe(2)
  })

  it('classifies the runtime credential on the SQLSTATE that means auth failure', () => {
    expect(script).toContain("return typeof code === 'string' && code.startsWith('28')")
    expect(script).toContain("const MISSING_DATABASE = '3D000'")
    expect(script, 'the old single bucket is gone').not.toMatch(/state: 'refused'/)
    for (const state of ['auth-failed', 'no-database', 'server-error', 'unreachable']) {
      expect(script, `${state} is a distinguishable outcome`).toContain(`state: '${state}'`)
    }
  })
})

describe('the Bicep prose describes the step that actually runs', () => {
  const files = readPresent(
    [
      'infra/modules/container-app.bicep',
      'infra/main.bicep',
      'infra/parameters/dev.bicepparam',
    ],
    2,
  )

  it.each(Object.entries(files))('%s does not claim the sweep is bootstrap-only', (_name, src) => {
    expect(src.toLowerCase()).not.toContain('row-level security on the bootstrap tables')
    expect(src.toLowerCase()).not.toContain('opens the bootstrap tables')
  })

  it.each(Object.entries(files))('%s does not tell the operator a boot re-syncs the password', (_name, src) => {
    expect(src.toLowerCase()).not.toContain('re-syncs the role if the password')
    expect(src.toLowerCase()).not.toContain('re-sync the role')
  })

  it('container-app.bicep says the sweep runs once, where the operator reads the flag', () => {
    expect(files['infra/modules/container-app.bicep']).toContain('THE SWEEP RUNS ONCE')
  })

  it('runRlsCutoverSweep is wired all the way to the container env var', () => {
    expect(files['infra/main.bicep']).toContain('param runRlsCutoverSweep bool = false')
    expect(files['infra/main.bicep']).toMatch(/runRlsCutoverSweep:\s*runRlsCutoverSweep/)
    expect(files['infra/modules/container-app.bicep']).toContain('param runRlsCutoverSweep bool = false')
    expect(files['infra/modules/container-app.bicep']).toContain("name: 'TOKENSCOPE_RLS_CUTOVER_SWEEP'")
    expect(readFileSync(resolve(ROOT, 'drizzle/cutover-rls-sweep.ts'), 'utf8')).toContain(
      "process.env.TOKENSCOPE_RLS_CUTOVER_SWEEP !== 'true'",
    )
    expect(readFileSync(resolve(ROOT, 'entrypoint.sh'), 'utf8')).toContain('tsx drizzle/cutover-rls-sweep.ts')
  })

  function paramDescription(src: string, param: string): string {
    const at = src.indexOf(`param ${param} bool`)
    expect(at, `no \`param ${param} bool\` in this template`).toBeGreaterThan(-1)
    const start = src.lastIndexOf("@description('", at)
    expect(start, `${param} has no @description`).toBeGreaterThan(-1)
    return src.slice(start, at)
  }

  it.each(['infra/main.bicep', 'infra/modules/container-app.bicep'])(
    '%s does not tell the operator that provisionAppRole sweeps',
    (name) => {
      const desc = paramDescription(files[name as keyof typeof files], 'provisionAppRole')
      expect(desc, 'provisionAppRole creates a role; it does not touch RLS').not.toMatch(/run the .{0,40}sweep/i)
      expect(desc, 'and it says so where the operator reads it').toMatch(/does NOT change row-level security/i)
    },
  )

  it('all three name the rotation flag as the only path that moves an existing password', () => {
    for (const [name, src] of Object.entries(files)) {
      expect(src, `${name} must name the flag`).toContain('rotateAppDbPassword')
      expect(src.toUpperCase(), `${name} must say what DOES move the password`).toMatch(
        /ONLY PATH THAT CHANGES AN EXISTING|THE ONE FLAG THAT CHANGES/,
      )
    }
  })

  it.each(Object.entries(files))('%s qualifies every "never touches the password" claim', (_name, src) => {
    const unqualified = src
      .split('\n')
      .filter((line) => /never touches (its|the) password/i.test(line))
      .filter((line) => !/unless|except/i.test(line))
    expect(unqualified, 'rotateAppDbPassword is the exception and the sentence has to carry it').toEqual([])
  })

  it('rotateAppDbPassword is wired all the way to the container env var', () => {
    expect(files['infra/main.bicep']).toContain('param rotateAppDbPassword bool = false')
    expect(files['infra/main.bicep']).toMatch(/rotateAppDbPassword:\s*rotateAppDbPassword && provisionAppRole/)
    expect(files['infra/modules/container-app.bicep']).toContain('param rotateAppDbPassword bool = false')
    expect(files['infra/modules/container-app.bicep']).toContain("name: 'TOKENSCOPE_ROTATE_APP_DB_PASSWORD'")
  })

  it('dev.bicepparam no longer prints the exit-2 recovery, which described a state that cannot occur', (ctx) => {
    const src = files['infra/parameters/dev.bicepparam']
    if (!src) return ctx.skip()
    expect(src).not.toContain('COMMITTED AND COULD NOT VERIFY')
    expect(src.toLowerCase()).not.toContain('set provisionappRole\n'.toLowerCase())
    expect(src).not.toMatch(/set provisionAppRole\s*\n?\s*\/\/\s*back to false/)
    expect(src, 'and it points at the lever the script actually prints').toContain('useAppRoleAtRuntime')
  })

  it('main.bicep and dev.bicepparam still say the sweep is one-time', () => {
    expect(files['infra/main.bicep']).toContain('ONE-TIME')
    if (files['infra/parameters/dev.bicepparam']) {
      expect(files['infra/parameters/dev.bicepparam']).toContain('ONE-TIME')
    }
  })
})

describe('the provisioning budget fits inside the container start probe', () => {
  const bicep = readFileSync(resolve(ROOT, 'infra/modules/container-app.bicep'), 'utf8')

  function startupWindowSeconds(): number {
    const block = bicep.slice(bicep.indexOf("type: 'Startup'"), bicep.indexOf("type: 'Liveness'"))
    const num = (key: string): number => {
      const m = block.match(new RegExp(`${key}:\\s*(\\d+)`))
      expect(m, `the Startup probe has no ${key}`).toBeTruthy()
      return Number(m![1])
    }
    return num('initialDelaySeconds') + num('failureThreshold') * num('periodSeconds')
  }

  function constMs(name: string, src = script): number {
    const m = src.match(new RegExp(`const ${name} = (?:Number\\([^)]*\\) \\|\\| )?([\\d_]+)`))
    expect(m, `${name} is gone from the script`).toBeTruthy()
    return Number(m![1].replace(/_/g, ''))
  }
  function constSeconds(name: string, src = script): number {
    return constMs(name, src)
  }
  function constPgSeconds(name: string, src = script): number {
    const m = src.match(new RegExp(`const ${name} = '(\\d+)s'`))
    expect(m, `${name} is gone, or is no longer a plain '<n>s' literal`).toBeTruthy()
    return Number(m![1])
  }

  it('the BOUNDED boot steps cannot themselves consume the start window', () => {
    const window = startupWindowSeconds()

    const budget = constMs('PROVISION_BUDGET_MS') / 1000
    const classifier = constSeconds('CONNECT_TIMEOUT_S') + constPgSeconds('PROBE_STATEMENT_TIMEOUT')

    const preflightSrc = readFileSync(resolve(ROOT, 'scripts/preflight.ts'), 'utf8')
    const preflight =
      Number(preflightSrc.match(/const CRITICAL_TIMEOUT_MS = [^|]*\|\|\s*(\d+)/)![1]) / 1000

    const sweepSrc = readFileSync(resolve(ROOT, 'drizzle/cutover-rls-sweep.ts'), 'utf8')
    const sweep = constMs('SWEEP_BUDGET_MS', sweepSrc) / 1000

    const gateSrc = readFileSync(resolve(ROOT, 'drizzle/assert-runtime-rls-safe.ts'), 'utf8')
    const gate = constMs('GATE_BUDGET_MS', gateSrc) / 1000

    const probeSrc = readFileSync(resolve(ROOT, 'scripts/preflight-rls.ts'), 'utf8')
    const postureProbe = constMs('POSTURE_PROBE_BUDGET_MS', probeSrc) / 1000

    const teardown = 5 + 5 + 5

    const bounded = preflight + postureProbe + budget + classifier + sweep + gate + teardown
    expect(
      bounded,
      `pre-flight (${preflight}s + ${postureProbe}s posture probe) + provisioning (${budget}s + ${classifier}s classifier) + the sweep (${sweep}s) + the binding gate (${gate}s) + ${teardown}s of client teardown must fit inside the ${window}s window on their own`,
    ).toBeLessThan(window)

    expect(
      window - bounded,
      `only ${window - bounded}s would remain for process launch and Nitro binding after the bounded steps`,
    ).toBeGreaterThanOrEqual(60)
  })

  it('migrate.ts really is unbounded, and no header quotes a stale start window', () => {
    const migrate = readFileSync(resolve(ROOT, 'drizzle/migrate.ts'), 'utf8')
    expect(migrate, 'if migrations ever get a bound, the header here has to be rewritten').not.toMatch(
      /statement_timeout|Promise\.race|BUDGET/,
    )
    const headers = {
      'drizzle/provision-app-role.ts': script,
      'drizzle/cutover-rls-sweep.ts': readFileSync(resolve(ROOT, 'drizzle/cutover-rls-sweep.ts'), 'utf8'),
      'drizzle/assert-runtime-rls-safe.ts': readFileSync(
        resolve(ROOT, 'drizzle/assert-runtime-rls-safe.ts'),
        'utf8',
      ),
      'entrypoint.sh': readFileSync(resolve(ROOT, 'entrypoint.sh'), 'utf8'),
    }
    const staleWindow = new RegExp(`\\b(?!${startupWindowSeconds()})\\d{3}s (?:window|start window)`)
    for (const [name, src] of Object.entries(headers)) {
      expect(
        src.split('\n').filter((l) => staleWindow.test(l)),
        `${name} quotes a startup window other than the ${startupWindowSeconds()}s Bicep configures`,
      ).toEqual([])
      expect(
        src.split('\n').filter((l) => /^\s*\*?\s*(?:·\s*)?[a-z-][\w-]*\s+\d+(\s*\+\s*[^=]+)?=\s*\d+\s*<\s*\d+/i.test(l)),
        `${name} writes out the startup arithmetic by hand; derive it in this test instead`,
      ).toEqual([])
    }
  })

  it('bounds every wait inside the deadline, so the common failures classify before it', () => {
    const budget = constMs('PROVISION_BUDGET_MS') / 1000
    const connect = constSeconds('CONNECT_TIMEOUT_S')
    const lockWait = Number(script.match(/const LOCK_WAIT = '(\d+)s'/)![1])

    expect(connect, 'unreachable database').toBeLessThan(budget)
    expect(connect + lockWait, 'a peer mid-provision').toBeLessThan(budget)
  })

  it('sets a statement_timeout on the pool, so the pre-mutation reads are bounded too', () => {
    expect(script).toContain('connection: { statement_timeout: POOL_STATEMENT_TIMEOUT }')
  })

  it('lifts the lock connection above the pool bound, so lock_timeout is what fires', () => {
    const lockWait = Number(script.match(/const LOCK_WAIT = '(\d+)s'/)![1])
    const lockStmt = Number(script.match(/const LOCK_WAIT_STATEMENT_TIMEOUT = '(\d+)s'/)![1])
    const poolStmt = Number(script.match(/const POOL_STATEMENT_TIMEOUT = '(\d+)s'/)![1])
    expect(poolStmt, 'the pool bound is the one that would pre-empt the wait').toBeLessThan(lockWait)
    expect(lockStmt, 'so the lock connection has to be raised above the wait it is doing').toBeGreaterThan(lockWait)
    expect(script, 'and it has to actually be applied to that connection').toContain(
      "SET statement_timeout = '${LOCK_WAIT_STATEMENT_TIMEOUT}'",
    )
  })
})
