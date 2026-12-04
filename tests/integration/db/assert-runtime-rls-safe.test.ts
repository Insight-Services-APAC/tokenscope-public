import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  RLS_BOOTSTRAP_TABLE_NAMES,
  RLS_CUTOVER_SWEEP_SEED_NAME,
  RLS_CUTOVER_SWEEP_VERSION,
} from '../../../scripts/rls-roles'

const REPO_ROOT = resolve(__dirname, '../../..')

function resolveTsx(): string {
  for (let dir = REPO_ROOT; ; dir = dirname(dir)) {
    const candidate = resolve(dir, 'node_modules/.bin/tsx')
    if (existsSync(candidate)) return candidate
    if (dirname(dir) === dir) throw new Error('tsx not found — entrypoint.sh runs the script with it')
  }
}
const TSX_BIN = resolveTsx()

const EXIT_UNSAFE = 6

let t: TestDb
// why(rls): what the migrations leave ENABLEd at head, read before any test sweeps, is what an upgrade brings to a cut-over install.
let enabledAtHead: string[] = []

interface RunResult {
  code: number
  out: string
}

function runGate(env: Record<string, string>): Promise<RunResult> {
  return runScript('drizzle/assert-runtime-rls-safe.ts', env)
}

function runSweep(env: Record<string, string>): Promise<RunResult> {
  return runScript('drizzle/cutover-rls-sweep.ts', env)
}

function runScript(script: string, env: Record<string, string>): Promise<RunResult> {
  return new Promise<RunResult>((done) => {
    execFile(
      process.execPath,
      [TSX_BIN, script],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
        timeout: 120_000,
      },
      (err, stdout, stderr) => {
        const raw = err ? (err as { code?: number | string }).code : 0
        done({ code: typeof raw === 'number' ? raw : err ? 1 : 0, out: `${stdout}${stderr}` })
      },
    )
  })
}

async function sweepAll(): Promise<void> {
  const rows = await t.client<{ relname: string }[]>`
    SELECT c.relname::text AS relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
  `
  for (const r of rows) {
    await t.client.unsafe(`ALTER TABLE "${r.relname}" NO FORCE ROW LEVEL SECURITY`)
    await t.client.unsafe(`ALTER TABLE "${r.relname}" DISABLE ROW LEVEL SECURITY`)
  }
}

// why(security): the app credential must be shaped like production's (LOGIN, no SUPERUSER, no BYPASSRLS, not an owner member); the owner URL would pass without the role being checked.
const APP_ROLE = 'gate_app_role'
const APP_PW = '9a1e-gate-app'

function appUrl(): string {
  const u = new URL(t.url)
  u.username = APP_ROLE
  u.password = APP_PW
  return u.toString()
}

beforeAll(async () => {
  t = await startTestDb()
  const rows = await t.client<{ relname: string }[]>`
    SELECT c.relname::text AS relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity AND NOT c.relforcerowsecurity
  `
  enabledAtHead = rows.map((r) => r.relname)
  await t.client.unsafe(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PW}'`)
  await t.client.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`)
  await t.client.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('the runtime binding gate', () => {
  it('is DORMANT and opens no connection when the runtime is not bound to the role', async () => {
    const r = await runGate({ DATABASE_URL: 'postgres://nobody:nobody@127.0.0.1:1/none' })
    expect(r.code, 'dormant is a clean exit').toBe(0)
    expect(r.out).toContain('dormant')
    expect(r.out, 'and it says it read nothing').toContain('Nothing read')
  })

  it('REFUSES while a bootstrap table is still RLS-ENABLED — design §5', async () => {
    await sweepAll()
    const victim = RLS_BOOTSTRAP_TABLE_NAMES[0]!
    await t.client.unsafe(`ALTER TABLE "${victim}" ENABLE ROW LEVEL SECURITY`)

    const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: appUrl() })
    expect(r.code, 'non-zero, so entrypoint.sh aborts the boot').toBe(EXIT_UNSAFE)
    expect(r.out).toContain('REFUSING TO START')
    expect(r.out).toContain(victim)
    expect(r.out, 'names the consequence, not just the state').toContain('fails to authenticate')
    expect(r.out, 'and a recovery').toContain('runRlsCutoverSweep')

    await t.client.unsafe(`ALTER TABLE "${victim}" DISABLE ROW LEVEL SECURITY`)
  })

  it('REFUSES while any table is ENABLED but not FORCEd — design §7', async () => {
    await sweepAll()
    await t.client.unsafe(`ALTER TABLE "allocation" ENABLE ROW LEVEL SECURITY`)

    const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: appUrl() })
    expect(r.code).toBe(EXIT_UNSAFE)
    expect(r.out).toContain('REFUSING TO START')
    expect(r.out).toContain('allocation')
    expect(r.out).toContain('design §7')

    await t.client.unsafe(`ALTER TABLE "allocation" DISABLE ROW LEVEL SECURITY`)
  })

  it('PASSES on a swept estate', async () => {
    await sweepAll()
    const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: appUrl() })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('posture is safe')
    expect(r.out, 'the identity half must also have confirmed').toContain('both urls agree')
  })

  it("PASSES with a phase's ENABLE+FORCE in place — it refuses UN-VETTED enforcement, not deliberate enforcement", async () => {
    await sweepAll()
    await t.client.unsafe(`ALTER TABLE "allocation" ENABLE ROW LEVEL SECURITY`)
    await t.client.unsafe(`ALTER TABLE "allocation" FORCE ROW LEVEL SECURITY`)

    const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: appUrl() })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('posture is safe')
    expect(r.out).toContain('both urls agree')

    await t.client.unsafe(`ALTER TABLE "allocation" NO FORCE ROW LEVEL SECURITY`)
    await t.client.unsafe(`ALTER TABLE "allocation" DISABLE ROW LEVEL SECURITY`)
  })

  it('REFUSES when the app url reaches a DIFFERENT database from the one it certified', async () => {
    await sweepAll()
    const otherDb = appUrl().replace(/\/[^/?]+(\?|$)/, '/postgres$1')
    expect(otherDb, 'the fixture must actually name a different database').not.toBe(appUrl())

    const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: otherDb })
    expect(r.code, r.out).toBe(EXIT_UNSAFE)
    expect(r.out).toContain('REFUSING TO START')
    expect(r.out, 'it must name WHICH url disagrees, not just that one does').toContain('DIFFERENT database')
    expect(r.out).toContain('postgres')
  })

  it('REFUSES when the app url cannot be queried at all — the url Nitro is about to bind', async () => {
    await sweepAll()
    const unreachable = 'postgres://nobody:nobody@127.0.0.1:1/none'
    const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: unreachable })
    expect(r.code, r.out).toBe(EXIT_UNSAFE)
    expect(r.out).toContain('could not be queried')
    expect(r.out, 'a refusal must not be preceded by a success claim').not.toContain('safe to bind')
    expect(r.out).not.toContain('both urls agree')
  })

  it('its own deadline REFUSES rather than hanging into the startup probe', async () => {
    await sweepAll()
    const r = await runGate({
      DATABASE_URL: t.url,
      TOKENSCOPE_APP_DATABASE_URL: t.url,
      TOKENSCOPE_RLS_GATE_BUDGET_MS: '1',
    })
    expect(r.code, r.out).toBe(EXIT_UNSAFE)
    expect(r.out).toContain('did not finish within')
    expect(r.out, 'an unchecked precondition is not a passed one').toContain('not a passed one')
  })

  for (const attr of ['BYPASSRLS', 'SUPERUSER'] as const) {
    it(`REFUSES a runtime role with ${attr} — it authenticates, but no policy binds it`, async () => {
      await sweepAll()
      const role = `drifted_${attr.toLowerCase()}`
      await t.client.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'pw' ${attr}`)
      try {
        await t.client.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`)
        const u = new URL(t.url)
        u.username = role
        u.password = 'pw'

        const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: u.toString() })
        expect(r.code, `a role no policy binds must not be certified.\n${r.out}`).toBe(EXIT_UNSAFE)
        expect(r.out).toContain('NOT SUBJECT')
        expect(r.out, 'it must name the attribute, not just refuse').toContain(attr)
        expect(r.out, 'and why it matters at every phase').toContain('FORCE does not bind it either')
      } finally {
        await t.client.unsafe(`REVOKE ALL ON SCHEMA public FROM ${role}`).catch(() => undefined)
        await t.client.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined)
      }
    })
  }

  it('REFUSES a runtime role that holds the table OWNER\'s privileges', async () => {
    await sweepAll()
    const [owner] = await t.client<{ o: string }[]>`
      SELECT pg_get_userbyid(c.relowner)::text AS o
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' LIMIT 1
    `
    await t.client.unsafe(`CREATE ROLE drifted_owner LOGIN PASSWORD 'pw' IN ROLE "${owner!.o}"`)
    try {
      const u = new URL(t.url)
      u.username = 'drifted_owner'
      u.password = 'pw'

      const r = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: u.toString() })
      expect(r.code, `an owning role bypasses every un-FORCEd table.\n${r.out}`).toBe(EXIT_UNSAFE)
      expect(r.out).toContain('NOT SUBJECT')
      expect(r.out).toContain("holds the OWNER's privileges")
    } finally {
      await t.client.unsafe(`DROP ROLE IF EXISTS drifted_owner`).catch(() => undefined)
    }
  })

  it('REFUSES rather than skipping when it cannot check at all', async () => {
    const r = await runGate({ TOKENSCOPE_APP_DATABASE_URL: t.url })
    expect(r.code).toBe(EXIT_UNSAFE)
    expect(r.out).toContain('cannot be checked')
  })
})

describe('an installation that cut over at sweep v1 and then upgraded to head (issue 861)', () => {
  afterAll(async () => {
    await sweepAll()
    await t.client`DELETE FROM seed_state WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}`
  })

  it('is refused at startup until the sweep runs, and starts once it has', async () => {
    expect(RLS_CUTOVER_SWEEP_VERSION, 'every cut-over install holds a v1 stamp; the fix is a newer version').toBeGreaterThan(1)
    const bootstrap = new Set<string>(RLS_BOOTSTRAP_TABLE_NAMES)
    const upgraded = enabledAtHead.filter((n) => !bootstrap.has(n))
    expect(upgraded, 'tables ENABLEd by migrations after v1').toEqual(
      expect.arrayContaining(['reporting_line', 'copilot_seat_roster', 'alert_condition', 'm365_person_day']),
    )

    await sweepAll()
    for (const name of upgraded) await t.client.unsafe(`ALTER TABLE "${name}" ENABLE ROW LEVEL SECURITY`)
    await t.client`
      INSERT INTO seed_state (name, version, applied_at) VALUES (${RLS_CUTOVER_SWEEP_SEED_NAME}, 1, now())
      ON CONFLICT (name) DO UPDATE SET version = 1
    `

    const refused = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: appUrl() })
    expect(refused.code, refused.out).toBe(EXIT_UNSAFE)
    expect(refused.out).toContain('reporting_line')

    const dormant = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: appUrl() })
    expect(dormant.code, dormant.out).toBe(0)
    expect(dormant.out, 'the sweep runs only on its own flag, which the cutover steps leave on').toContain('dormant')

    const swept = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(swept.code, swept.out).toBe(0)
    expect(swept.out).toContain(`v1 → v${RLS_CUTOVER_SWEEP_VERSION}`)
    expect(swept.out).toContain('verified')

    const started = await runGate({ DATABASE_URL: t.url, TOKENSCOPE_APP_DATABASE_URL: appUrl() })
    expect(started.code, started.out).toBe(0)
    expect(started.out).toContain('posture is safe')
  })
})
