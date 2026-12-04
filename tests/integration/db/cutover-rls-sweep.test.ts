import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import postgres from 'postgres'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  RLS_BOOTSTRAP_TABLE_NAMES,
  RLS_CUTOVER_SWEEP_SEED_NAME,
  RLS_CUTOVER_SWEEP_VERSION,
  RLS_PROVISION_LOCK_CLASS,
  RLS_PROVISION_LOCK_KEY,
  RLS_CUTOVER_SWEEP_LOCK_KEY,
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

const sfx = randomUUID().replace(/-/g, '').slice(0, 10)
// why(rls): a real non-owner login role, the only kind RLS binds without FORCE.
const READER = `sweep_reader_${sfx}`
const READER_PW = '9a1e-sweep-reader'

const TEAMMATE_ID = '9a1e0000-0000-4000-8000-000000000201'

let t: TestDb
let accessHash = ''

interface RunResult {
  code: number
  out: string
}

function runSweep(env: Record<string, string>): Promise<RunResult> {
  return new Promise<RunResult>((done) => {
    execFile(
      process.execPath,
      [TSX_BIN, 'drizzle/cutover-rls-sweep.ts'],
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

async function posture(): Promise<Map<string, { enabled: boolean; forced: boolean }>> {
  const rows = await t.client<{ relname: string; enabled: boolean; forced: boolean }[]>`
    SELECT c.relname, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  `
  return new Map(rows.map((r) => [r.relname, { enabled: r.enabled, forced: r.forced }]))
}

async function ledgerVersion(): Promise<number | undefined> {
  const [row] = await t.client<{ version: number }[]>`
    SELECT version FROM seed_state WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
  `
  return row?.version
}

function readerClient(): postgres.Sql {
  const u = new URL(t.url)
  u.username = encodeURIComponent(READER)
  u.password = encodeURIComponent(READER_PW)
  return postgres(u.toString(), { max: 1, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
}

async function bearerRowsAsReader(): Promise<number> {
  const app = readerClient()
  try {
    const rows = await app`
      SELECT tok.teammate_id
        FROM oauth_token tok
        JOIN teammate tm ON tm.id = tok.teammate_id
        JOIN org_unit ou ON ou.id = tm.org_unit_id
       WHERE tok.access_token_hash = ${accessHash}
       LIMIT 1
    `
    return rows.length
  } finally {
    await app.end({ timeout: 5 }).catch(() => undefined)
  }
}

beforeAll(async () => {
  t = await startTestDb()

  const [region] = await t.db.insert(schema.region).values({ code: 'sw-cutover', displayName: 'Sweep' }).returning()
  const [unit] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId: region!.id,
      path: 'swCutover',
      code: 'default',
      displayName: 'Sweep (default)',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  await t.db.insert(schema.teammate).values({
    id: TEAMMATE_ID,
    entraOid: 'oid-cutover-sweep',
    email: 'sweep@x.test',
    displayName: 'Sweep Dev',
    regionId: region!.id,
    orgUnitId: unit!.id,
    role: 'developer',
  })
  const [client] = await t.db
    .insert(schema.oauthClient)
    .values({
      clientSecretHash: 'csh-sweep',
      clientName: 'sweep',
      redirectUris: ['http://127.0.0.1:7778/callback'],
    })
    .returning()
  accessHash = 'sweep-access-hash'
  const now = Date.now()
  await t.db.insert(schema.oauthToken).values({
    accessTokenHash: accessHash,
    refreshTokenHash: 'sweep-refresh-hash',
    clientId: client!.clientId,
    teammateId: TEAMMATE_ID,
    scope: 'tokenscope.emit',
    accessIssuedAt: new Date(now),
    accessExpiresAt: new Date(now + 3_600_000),
    refreshIssuedAt: new Date(now),
    refreshExpiresAt: new Date(now + 86_400_000),
  })

  await t.client.unsafe(`
    CREATE ROLE ${READER} LOGIN PASSWORD '${READER_PW}' NOINHERIT;
    GRANT USAGE ON SCHEMA public TO ${READER};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${READER};
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${READER};
  `)
}, 180_000)

afterAll(async () => {
  await t.client.unsafe(`DROP OWNED BY ${READER}`).catch(() => undefined)
  await t.client.unsafe(`DROP ROLE IF EXISTS ${READER}`).catch(() => undefined)
  await stopTestDb(t)
})

describe('dormant unless its own flag is set', () => {
  it('the migrations left every bootstrap table RLS-ENABLED (otherwise nothing below proves anything)', async () => {
    const before = await posture()
    for (const table of RLS_BOOTSTRAP_TABLE_NAMES) {
      expect(before.get(table)?.enabled, `${table} should start RLS-enabled`).toBe(true)
    }
  })

  const dormantCases: Array<[string, Record<string, string>]> = [
    ['no flag at all', {}],
    ['the flag set to something other than true', { TOKENSCOPE_RLS_CUTOVER_SWEEP: '1' }],
    ['the provisioning opt-in instead of its own', { TOKENSCOPE_PROVISION_APP_ROLE: 'true' }],
  ]

  it.each(dormantCases)('with %s it exits 0, says so, and touches nothing', async (_label, env) => {
    const before = await posture()
    const r = await runSweep({ DATABASE_URL: t.url, ...env })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('dormant')
    expect(await posture()).toEqual(before)
    expect(await ledgerVersion(), 'a dormant run must not stamp').toBeUndefined()
  })

  it('opted in with no DATABASE_URL it fails loudly instead of pretending', async () => {
    const r = await runSweep({ TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('DATABASE_URL')
  })
})

describe('the sweep IS the cutover', () => {
  let sweepOut = ''

  it('BEFORE it, a non-owner cannot run the pre-identity bearer read at all', async () => {
    expect(await bearerRowsAsReader(), 'RLS is ENABLEd on oauth_token/teammate/org_unit').toBe(0)
  })

  it('disables RLS on EVERY RLS-enabled table, not just the bootstrap set', async () => {
    const before = await posture()
    const enabledBefore = [...before].filter(([, p]) => p.enabled).map(([n]) => n)
    const bootstrap = new Set<string>(RLS_BOOTSTRAP_TABLE_NAMES)
    const nonBootstrap = enabledBefore.filter((n) => !bootstrap.has(n))
    expect(nonBootstrap.length).toBeGreaterThan(0)
    expect(nonBootstrap, 'inbox_item_self has no admin arm, so it breaks at cutover, not at phase 2').toContain(
      'inbox_item',
    )

    const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    sweepOut = r.out
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('APPLIED')
    expect(r.out).toContain('verified')

    const after = await posture()
    const stillEnabled = [...after].filter(([, p]) => p.enabled).map(([n]) => n)
    expect(stillEnabled, 'nothing may still bind a non-owner after the cutover sweep').toEqual([])
  })

  it('AFTER it, the same read returns the real row — that is the whole point', async () => {
    expect(await bearerRowsAsReader()).toBe(1)
  })

  it('names the bootstrap subset explicitly — it is load-bearing for a different reason (§5)', () => {
    expect(sweepOut).toContain('bootstrap set')
    for (const table of RLS_BOOTSTRAP_TABLE_NAMES) expect(sweepOut).toContain(table)
    expect(sweepOut).toMatch(/left ENABLED because a phase FORCEd them/)
  })

  it('records it in seed_state, the run-once ledger the org-structure seed uses', async () => {
    expect(await ledgerVersion()).toBe(RLS_CUTOVER_SWEEP_VERSION)
  })

  it('a second run with the flag still on changes nothing and says what it would have done', async () => {
    const before = await posture()
    const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('NOT re-run')
    expect(r.out).toContain('Changed nothing')
    expect(await posture()).toEqual(before)
  })
})

describe('a FORCEd table is a phase’s work, and the sweep never takes it back', () => {
  afterAll(async () => {
    await t.client
      .unsafe(
        `ALTER TABLE cou_owner NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE cou_owner DISABLE ROW LEVEL SECURITY;
         ALTER TABLE allocation DISABLE ROW LEVEL SECURITY;`,
      )
      .catch(() => undefined)
    await t.client`
      UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
    `
  })

  it('a stamped ledger leaves a phase’s ENABLE+FORCE and an operator’s bare ENABLE alone', async () => {
    await t.client.unsafe(`
      ALTER TABLE cou_owner ENABLE ROW LEVEL SECURITY;
      ALTER TABLE cou_owner FORCE ROW LEVEL SECURITY;
      ALTER TABLE allocation ENABLE ROW LEVEL SECURITY;
    `)
    const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('NOT re-run')
    expect(r.out, 'the plan is still computed and logged, so the state is visible').toContain(
      'Would have disabled 1 table(s): allocation',
    )
    expect(r.out).toContain('left ENABLED because a phase FORCEd them: cou_owner')

    const after = await posture()
    expect(after.get('cou_owner')?.enabled, 'phase 1 FORCEd this').toBe(true)
    expect(after.get('allocation')?.enabled, 'and a stamped ledger is not this script’s to act on').toBe(true)
  })

  it('SWEEPS again after a version bump — and STILL will not touch the FORCEd table', async () => {
    await t.client.unsafe(`
      CREATE TABLE late_migration_rls (id bigserial PRIMARY KEY, note text);
      ALTER TABLE late_migration_rls ENABLE ROW LEVEL SECURITY;
      GRANT SELECT ON late_migration_rls TO ${READER};
    `)
    try {
      const before = await posture()
      expect(before.get('cou_owner')).toEqual({ enabled: true, forced: true })
      expect(before.get('allocation')).toEqual({ enabled: true, forced: false })
      expect(before.get('late_migration_rls')?.enabled).toBe(true)

      await t.client`
        UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION - 1} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
      `
      const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('APPLIED')
      expect(r.out).toContain(`v${RLS_CUTOVER_SWEEP_VERSION - 1} → v${RLS_CUTOVER_SWEEP_VERSION}`)

      const after = await posture()
      expect(after.get('late_migration_rls')?.enabled, 'the repair for the mixed-revision window must work').toBe(false)
      expect(after.get('allocation')?.enabled, 'an unvetted table is swept by a bump').toBe(false)
      expect(
        after.get('cou_owner'),
        'THE FIX: a bump may not revert a phase. The ledger decides WHETHER, not WHAT.',
      ).toEqual({ enabled: true, forced: true })
    } finally {
      await t.client.unsafe('DROP TABLE IF EXISTS late_migration_rls').catch(() => undefined)
    }
  })

  it('exits 5 — not 1 — when the transaction COMMITTED and verification then failed', async () => {
    await t.client.unsafe(`
      CREATE TABLE post_commit_work (id bigserial PRIMARY KEY);
      ALTER TABLE post_commit_work ENABLE ROW LEVEL SECURITY;
      CREATE TABLE post_commit_sentinel (id bigserial PRIMARY KEY);
      CREATE FUNCTION enable_sentinel_rls() RETURNS event_trigger AS $$
      BEGIN
        IF NOT (SELECT relrowsecurity FROM pg_class WHERE relname = 'post_commit_sentinel') THEN
          EXECUTE 'ALTER TABLE post_commit_sentinel ENABLE ROW LEVEL SECURITY';
        END IF;
      END;
      $$ LANGUAGE plpgsql;
      CREATE EVENT TRIGGER sentinel_rls ON ddl_command_end
        WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION enable_sentinel_rls();
    `)
    try {
      const before = await posture()
      expect(before.get('post_commit_sentinel'), 'the sentinel starts clean, or this proves nothing').toEqual({
        enabled: false,
        forced: false,
      })
      expect(before.get('post_commit_work')?.enabled, 'and there is real work for the sweep to commit').toBe(true)

      await t.client`
        UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION - 1} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
      `
      const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })

      expect(r.code, `exit 5, never 1 — the recovery differs.\n${r.out}`).toBe(5)
      expect(r.out, 'verification is what failed').toContain('verification failed')
      expect(r.out).toContain('post_commit_sentinel')
      expect(r.out, 'and the operator is told the retry will not happen').toContain(
        'DO NOT ASSUME THE NEXT BOOT RETRIES',
      )
      expect(r.out, 'with the recovery that actually works').toContain('RLS_CUTOVER_SWEEP_VERSION')
      expect(r.out, 'this run committed, and must say so rather than hedging').toContain('transaction COMMITTED')

      const after = await posture()
      expect(after.get('post_commit_work')?.enabled, 'the DDL committed').toBe(false)
      const [stamp] = await t.client<{ version: number }[]>`
        SELECT version FROM seed_state WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
      `
      expect(stamp?.version, 'the stamp committed with it — this is why the next boot will not retry').toBe(
        RLS_CUTOVER_SWEEP_VERSION,
      )
    } finally {
      await t.client.unsafe('DROP EVENT TRIGGER IF EXISTS sentinel_rls').catch(() => undefined)
      await t.client.unsafe('DROP FUNCTION IF EXISTS enable_sentinel_rls()').catch(() => undefined)
      await t.client.unsafe('DROP TABLE IF EXISTS post_commit_sentinel').catch(() => undefined)
      await t.client.unsafe('DROP TABLE IF EXISTS post_commit_work').catch(() => undefined)
    }
  })
})

describe('a FORCEd BOOTSTRAP table is refused, not resolved', () => {
  const VICTIM = 'audit_event'

  afterAll(async () => {
    await t.client
      .unsafe(
        `ALTER TABLE ${VICTIM} NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE ${VICTIM} DISABLE ROW LEVEL SECURITY;`,
      )
      .catch(() => undefined)
    await t.client`
      UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
    `
  })

  it('with the ledger BEHIND it exits 4, changes nothing, and stamps nothing', async () => {
    await t.client.unsafe(`
      ALTER TABLE ${VICTIM} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${VICTIM} FORCE ROW LEVEL SECURITY;
      ALTER TABLE allocation ENABLE ROW LEVEL SECURITY;
    `)
    await t.client`
      UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION - 1} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
    `
    const before = await posture()
    expect(before.get('allocation')?.enabled).toBe(true)

    const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })

    expect(r.code, r.out).toBe(4)
    expect(r.out).toContain('CONFLICT')
    expect(r.out).toContain(VICTIM)
    expect(r.out, 'both readings, because naming one IS picking a winner').toContain('design §5')
    expect(r.out).toContain('design §7')
    expect(r.out, 'the §5 resolution names the symbol that exists at that path').toContain(
      'RLS_BOOTSTRAP_TABLE_NAMES in scripts/rls-roles.ts',
    )
    expect(r.out, 'the §7 resolution').toContain(`ALTER TABLE ${VICTIM} NO FORCE ROW LEVEL SECURITY`)
    expect(
      r.out,
      'the §7 resolution must be shippable by the people who have this repo — there is no DBA and no interactive database access here',
    ).toContain('MIGRATION')
    expect(r.out).toContain('Nothing was changed and the ledger was NOT stamped')

    expect(await posture(), 'a refusal must not half-sweep').toEqual(before)
    expect(
      await ledgerVersion(),
      'stamping a refusal would mean the next boot skips the sweep that never ran',
    ).toBe(RLS_CUTOVER_SWEEP_VERSION - 1)
  })

  it('with the ledger CURRENT it is loud but not a refusal — nothing was asked of it', async () => {
    await t.client`
      UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
    `
    const before = await posture()
    const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('CONFLICT PRESENT')
    expect(r.out).toContain(VICTIM)
    expect(r.out, 'and it says what a bump would do about it').toContain('exit 4')
    expect(await posture()).toEqual(before)
  })
})

describe('the decision is re-made under the lock', () => {
  afterAll(async () => {
    await t.client
      .unsafe(
        `ALTER TABLE allocation NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE allocation DISABLE ROW LEVEL SECURITY;`,
      )
      .catch(() => undefined)
    await t.client`
      UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
    `
  })

  it('a table FORCEd after the plan and before the ALTER is skipped, not swept', async () => {
    await t.client.unsafe(`ALTER TABLE allocation ENABLE ROW LEVEL SECURITY`)
    await t.client`
      UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION - 1} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
    `

    const blocker = postgres(t.url, { max: 1 })
    let r: RunResult
    try {
      let forceAndCommit = (): void => undefined
      const go = new Promise<void>((res) => (forceAndCommit = res))
      const holding = new Promise<void>((taken) => {
        void blocker
          .begin(async (tx) => {
            await tx.unsafe('LOCK TABLE allocation IN ACCESS EXCLUSIVE MODE')
            taken()
            await go
            await tx.unsafe('ALTER TABLE allocation FORCE ROW LEVEL SECURITY')
          })
          .catch(() => undefined)
      })
      await holding

      const run = runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
      let waiters = 0
      for (let i = 0; i < 40 && waiters === 0; i++) {
        const [row] = await t.client<{ n: number }[]>`
          SELECT count(*)::int AS n
            FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
           WHERE c.relname = 'allocation' AND NOT l.granted
        `
        waiters = row?.n ?? 0
        if (waiters === 0) await new Promise((done) => setTimeout(done, 250))
      }
      expect(waiters, 'the sweep must be WAITING on the table, not merely slow').toBeGreaterThan(0)

      forceAndCommit()
      r = await run
    } finally {
      await blocker.end({ timeout: 5 }).catch(() => undefined)
    }

    expect(r.code, r.out).toBe(0)
    const after = await posture()
    expect(after.get('allocation'), 'the FORCE landed in the window and must be honoured').toEqual({
      enabled: true,
      forced: true,
    })
    expect(r.out, 'and the skip is named, not silent').toContain('FORCEd by a phase between the plan and the lock')
  }, 90_000)
})

describe('bounded, serialised, and honest about what it did', () => {
  it('uses a lock key DISJOINT from provisioning’s, so the two steps do not queue on each other', async () => {
    const holder = postgres(t.url, { max: 1 })
    try {
      await holder`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`
      expect(RLS_CUTOVER_SWEEP_LOCK_KEY, 'two steps, two keys').not.toBe(RLS_PROVISION_LOCK_KEY)
      const started = Date.now()
      const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
      expect(r.code, r.out).toBe(0)
      expect(Date.now() - started, 'it must not have waited out a lock it does not use').toBeLessThan(10_000)
    } finally {
      await holder`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      await holder.end({ timeout: 5 }).catch(() => undefined)
    }
  }, 60_000)

  it('waits on ITS OWN key, and gives up rather than hanging boot', async () => {
    const holder = postgres(t.url, { max: 1 })
    try {
      await holder`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_CUTOVER_SWEEP_LOCK_KEY}::int)`
      const r = await runSweep({ DATABASE_URL: t.url, TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true' })
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('another replica holds the cutover-sweep lock')
      expect(r.out).toContain('SQLSTATE 55P03')
    } finally {
      await holder`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_CUTOVER_SWEEP_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      await holder.end({ timeout: 5 }).catch(() => undefined)
    }
  }, 120_000)

  it('its deadline really fires mid-run, and reports what had happened', async () => {
    const holder = postgres(t.url, { max: 1 })
    try {
      await holder`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_CUTOVER_SWEEP_LOCK_KEY}::int)`
      const started = Date.now()
      const r = await runSweep({
        DATABASE_URL: t.url,
        TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true',
        TOKENSCOPE_RLS_SWEEP_BUDGET_MS: '2000',
      })
      const elapsed = Date.now() - started
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('BUDGET EXCEEDED')
      expect(r.out).toContain('did not finish within 2s')
      expect(elapsed, 'a run that took the whole lock wait ended on the lock').toBeLessThan(12_000)
      expect(r.out).toContain('nothing was committed')
    } finally {
      await holder`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_CUTOVER_SWEEP_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      await holder.end({ timeout: 5 }).catch(() => undefined)
    }
  }, 60_000)

  it('exits 1 when the deadline lands INSIDE the transaction but before any write', async () => {
    const holder = postgres(t.url, { max: 1 })
    let release: (() => void) | undefined
    try {
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const holding = holder.begin(async (tx) => {
        await tx.unsafe('LOCK TABLE teammate IN ACCESS EXCLUSIVE MODE')
        await held
      })
      await new Promise((r) => setTimeout(r, 500))

      await t.client`
        UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION - 1} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
      `
      const r = await runSweep({
        DATABASE_URL: t.url,
        TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true',
        TOKENSCOPE_RLS_SWEEP_BUDGET_MS: '2000',
      })

      expect(r.code, `nothing was written, so a retry IS the correct advice.\n${r.out}`).toBe(1)
      expect(r.out).toContain('BUDGET EXCEEDED')
      expect(
        r.out,
        'the transaction was open but had issued nothing — saying "may be stamped" here is the false claim in the other direction',
      ).toContain('nothing was committed')
      expect(r.out).not.toContain('DO NOT ASSUME THE NEXT BOOT RETRIES')

      release?.()
      await holding
    } finally {
      release?.()
      await holder.end({ timeout: 5 }).catch(() => undefined)
    }
  }, 60_000)

  it('exits 5 when the deadline lands mid-COMMIT — writes issued, outcome unknowable', async () => {
    await t.client.unsafe(`
      CREATE TABLE inflight_work (id bigserial PRIMARY KEY);
      ALTER TABLE inflight_work ENABLE ROW LEVEL SECURITY;
      CREATE FUNCTION stall_the_commit() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_sleep(6);
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql;
      CREATE CONSTRAINT TRIGGER stall_commit
        AFTER INSERT OR UPDATE ON seed_state
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION stall_the_commit();
    `)
    try {
      await t.client`
        UPDATE seed_state SET version = ${RLS_CUTOVER_SWEEP_VERSION - 1} WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
      `
      const started = Date.now()
      const r = await runSweep({
        DATABASE_URL: t.url,
        TOKENSCOPE_RLS_CUTOVER_SWEEP: 'true',
        TOKENSCOPE_RLS_SWEEP_BUDGET_MS: '3000',
      })
      const elapsed = Date.now() - started

      expect(r.code, `the outcome is unknowable, so it may not claim a retry.\n${r.out}`).toBe(5)
      expect(r.out).toContain('BUDGET EXCEEDED')
      expect(
        r.out,
        'the honest report: the writes were issued and only the COMMIT was outstanding',
      ).toContain('only the COMMIT was outstanding')
      expect(r.out).toContain('DO NOT ASSUME THE NEXT BOOT RETRIES')
      expect(
        r.out,
        'and it must NOT claim the transaction committed, which it cannot know',
      ).not.toContain('The transaction COMMITTED, so seed_state')

      expect(elapsed, 'the deadline fired during the commit, not after it').toBeLessThan(12_000)
    } finally {
      await t.client.unsafe('DROP TRIGGER IF EXISTS stall_commit ON seed_state').catch(() => undefined)
      await t.client.unsafe('DROP FUNCTION IF EXISTS stall_the_commit()').catch(() => undefined)
      await t.client.unsafe('DROP TABLE IF EXISTS inflight_work').catch(() => undefined)
    }
  }, 60_000)
})
