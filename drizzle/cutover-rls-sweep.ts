import type postgres from 'postgres'
import { createDbClient } from './connect'
import { bootDdl, pgCode, type BootDb } from './boot-sql'
import {
  BOOTSTRAP_ENABLED_CONSEQUENCE,
  UNVETTED_CONSEQUENCE,
  bindingHazards,
  readPosture,
  type TablePosture,
} from './rls-binding'
import {
  RLS_BOOTSTRAP_TABLE_NAMES,
  RLS_CUTOVER_SWEEP_SEED_NAME,
  RLS_CUTOVER_SWEEP_VERSION,
  RLS_PROVISION_LOCK_CLASS,
  RLS_CUTOVER_SWEEP_LOCK_KEY,
} from '../scripts/rls-roles'

const TAG = '[cutover-rls-sweep]'
const { assertSafeIdentifier, execDdl } = bootDdl(TAG)

const EXIT_SWEEP_CONFLICT = 4

const EXIT_COMMITTED_THEN_FAILED = 5

const SWEEP_BUDGET_MS = Number(process.env.TOKENSCOPE_RLS_SWEEP_BUDGET_MS) || 30_000
const CONNECT_TIMEOUT_S = 10
const POOL_STATEMENT_TIMEOUT = '10s'
const TX_STATEMENT_TIMEOUT = '15s'
const TX_LOCK_TIMEOUT = '5s'
const LOCK_WAIT = '15s'
const LOCK_WAIT_STATEMENT_TIMEOUT = '20s'

class SweepConflictError extends Error {
  readonly tables: string[]
  constructor(tables: string[], when: string) {
    super(conflictMessage(tables, when))
    this.name = 'SweepConflictError'
    this.tables = tables
  }
}

function isSweepConflict(err: unknown): boolean {
  for (let cur = err, hops = 0; cur instanceof Error && hops < 8; cur = cur.cause, hops++) {
    if (cur.name === 'SweepConflictError') return true
  }
  return false
}

function conflictMessage(tables: string[], when: string): string {
  const list = tables.join(', ')
  const first = tables[0]!
  return (
    `${TAG} CONFLICT — REFUSING TO SWEEP (${when}). Nothing was changed and the ledger was NOT stamped.\n` +
    `Bootstrap table(s) ${list} are RLS-ENABLED **and** FORCEd, and the two things that are true of them cannot both be honoured:\n` +
    `  · design §5 — these are read BEFORE any RLS identity can exist (the bearer lookup discovers the teammate FROM oauth_token, joining teammate and org_unit; /setup/redeem reads instance_attestation; the pre-identity paths audit themselves). ` +
    `A non-owner is bound by ENABLE alone, so the cutover must DISABLE them or every device fails to authenticate.\n` +
    `  · design §7 — a table that is ENABLEd and FORCEd was turned on by a rollout phase, and a boot script that reverts one is the defect this step was rewritten to end.\n` +
    `This step will not pick a winner silently. Resolve it deliberately, then re-run.\n` +
    `BOTH resolutions ship as CODE. There is no DBA on this project and no interactive database access: a recovery that begins "connect to Postgres and run" is not executable by anyone here, so neither of these asks you to.\n` +
    `  · if the PHASE is right — the pre-identity reads have been given an identity, so the table no longer has to be readable un-scoped — take it out of RLS_BOOTSTRAP_TABLE_NAMES in scripts/rls-roles.ts (and its entry, with the reason, from RLS_BOOTSTRAP_TABLES in server/db/rls-bootstrap.ts — the drift guard in tests/unit/db/rls-bootstrap-lists-agree.test.ts fails if you change only one) and ship that. ` +
    `tests/integration/db/rls-bootstrap-set.test.ts is what proves each entry is still load-bearing.\n` +
    `  · if the SWEEP is right — the table is still read before any identity exists — undo the phase in a MIGRATION, which is the only door this deployment has: add one to drizzle/migrations/ containing ` +
    `\`ALTER TABLE ${first} NO FORCE ROW LEVEL SECURITY; ALTER TABLE ${first} DISABLE ROW LEVEL SECURITY;\` (and the same for each table named above), then deploy. entrypoint.sh runs migrations before this step, so the next boot sweeps cleanly.\n` +
    `Left as it is, the moment the runtime connects as the non-owner role this table binds the app un-scoped on a path that runs before any identity exists. Which surface breaks depends on which table: oauth_token, teammate or org_unit stops the bearer lookup for every device; instance_attestation makes /setup/redeem 401 a perfectly valid handoff; audit_event rolls back the enrolments that audit themselves — that one is a pre-identity WRITE rather than a read, refused by a policy admitting only global-finops and platform-admin. What they share is running before any identity exists, so none of them can scope itself.`
  )
}

interface SweepPlan {
  toDisable: string[]
  leftForced: string[]
  conflicts: string[]
  forcedButDisabled: string[]
}

// why(rls): an ENABLEd and FORCEd table belongs to a rollout phase and is never disabled here; FORCE SURVIVES DISABLE, so read both flags.
function planSweep(posture: TablePosture[]): SweepPlan {
  const bootstrap = new Set<string>(RLS_BOOTSTRAP_TABLE_NAMES)
  const plan: SweepPlan = { toDisable: [], leftForced: [], conflicts: [], forcedButDisabled: [] }
  for (const t of posture) {
    if (!t.enabled) {
      if (t.forced) plan.forcedButDisabled.push(t.relname)
      continue
    }
    if (!t.forced) plan.toDisable.push(t.relname)
    else if (bootstrap.has(t.relname)) plan.conflicts.push(t.relname)
    else plan.leftForced.push(t.relname)
  }
  return plan
}

/** The sweep version already applied to this database; 0 = never. */
async function readSweptVersion(sql: BootDb): Promise<number> {
  const [row] = await sql<{ version: number }[]>`
    SELECT version FROM seed_state WHERE name = ${RLS_CUTOVER_SWEEP_SEED_NAME}
  `
  return row?.version ?? 0
}

interface Applied {
  disabled: string[]
  skippedNewlyForced: string[]
}

async function applySweep(tx: BootDb, plan: SweepPlan): Promise<Applied> {
  const bootstrap = new Set<string>(RLS_BOOTSTRAP_TABLE_NAMES)
  const targets = [...new Set([...plan.toDisable, ...RLS_BOOTSTRAP_TABLE_NAMES])].sort()
  for (const relname of targets) {
    await execDdl(tx, 'LOCK TABLE %I IN ACCESS EXCLUSIVE MODE', [relname])
  }

  const under = await readPosture(tx)
  const byName = new Map(under.map((t) => [t.relname, t]))
  const conflicts = targets.filter((t) => bootstrap.has(t) && byName.get(t)?.enabled && byName.get(t)?.forced)
  if (conflicts.length > 0) throw new SweepConflictError(conflicts, 'found under the lock, mid-sweep')

  const disabled: string[] = []
  const skippedNewlyForced: string[] = []
  for (const relname of plan.toDisable) {
    const now = byName.get(relname)
    if (!now?.enabled) continue
    if (now.forced) {
      skippedNewlyForced.push(relname)
      continue
    }
    await execDdl(tx, 'ALTER TABLE %I DISABLE ROW LEVEL SECURITY', [relname])
    disabled.push(relname)
  }
  return { disabled, skippedNewlyForced }
}

async function verify(sql: BootDb): Promise<void> {
  const { bootstrapStillEnabled, bindingUnvetted } = bindingHazards(await readPosture(sql))
  if (bootstrapStillEnabled.length > 0) {
    throw new Error(
      `${TAG} verification failed: RLS is still ENABLED on ${bootstrapStillEnabled.join(', ')}. ` +
        BOOTSTRAP_ENABLED_CONSEQUENCE,
    )
  }
  if (bindingUnvetted.length > 0) {
    throw new Error(
      `${TAG} verification failed: RLS is ENABLED but not FORCEd on ${bindingUnvetted.join(', ')}. ` +
        UNVETTED_CONSEQUENCE,
    )
  }
  console.warn(
    `${TAG} verified: no RLS-enabled table binds the app un-FORCEd, and every bootstrap table is DISABLEd.`,
  )
}

function describePlan(plan: SweepPlan): string {
  const bootstrap = new Set<string>(RLS_BOOTSTRAP_TABLE_NAMES)
  const bootstrapNamed = plan.toDisable.filter((t) => bootstrap.has(t))
  const otherNamed = plan.toDisable.filter((t) => !bootstrap.has(t))
  return (
    `bootstrap set (${bootstrapNamed.length}/${RLS_BOOTSTRAP_TABLE_NAMES.length}): ${
      bootstrapNamed.join(', ') || 'none (already disabled)'
    }; others: ${otherNamed.join(', ') || 'none'}`
  )
}

function reportContext(plan: SweepPlan): void {
  console.warn(`${TAG} left ENABLED because a phase FORCEd them: ${plan.leftForced.join(', ') || 'none'}.`)
  if (plan.forcedButDisabled.length > 0) {
    console.warn(
      `${TAG} FORCEd but DISABLED (inert — FORCE binds nobody while RLS is off — but the flag is sticky, so a bare ENABLE would bind the OWNER too): ${plan.forcedButDisabled.join(
        ', ',
      )}.`,
    )
  }
}

const progress = { txStarted: false, writesIssued: false, committed: false, verified: false, disabled: 0 }

function progressLine(): string {
  if (progress.committed) {
    return `the transaction COMMITTED: RLS was disabled on ${progress.disabled} table(s) and the ledger was stamped.`
  }
  if (progress.writesIssued) {
    return 'every write had been ISSUED and only the COMMIT was outstanding, so the OUTCOME IS UNKNOWN — it may or may not have committed. Read the RLS posture (/api/v1/admin/diagnostics/rls-posture) before assuming either way.'
  }
  if (progress.txStarted) {
    return 'the transaction was open but had NOT issued its writes, so nothing was committed — an open transaction that never returns is rolled back when this process exits.'
  }
  return 'nothing was committed — every write is in one transaction and it had not started.'
}

async function commitSweep(sql: postgres.Sql<Record<string, unknown>>, plan: SweepPlan): Promise<Applied> {
  progress.txStarted = true
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = '${TX_STATEMENT_TIMEOUT}'`)
      await tx.unsafe(`SET LOCAL lock_timeout = '${TX_LOCK_TIMEOUT}'`)
      const result = await applySweep(tx, plan)
      await tx`
        INSERT INTO seed_state (name, version, applied_at)
        VALUES (${RLS_CUTOVER_SWEEP_SEED_NAME}, ${RLS_CUTOVER_SWEEP_VERSION}, now())
        ON CONFLICT (name) DO UPDATE
          SET version = GREATEST(seed_state.version, EXCLUDED.version),
              applied_at = EXCLUDED.applied_at
      `
      progress.writesIssued = true
      return result
    })
  } catch (err) {
    progress.txStarted = false
    progress.writesIssued = false
    throw err
  }
}

async function run(url: string): Promise<void> {
  const sql = createDbClient(url, {
    max: 2,
    idle_timeout: 5,
    connect_timeout: CONNECT_TIMEOUT_S,
    connection: { statement_timeout: POOL_STATEMENT_TIMEOUT },
  })
  let lock: Awaited<ReturnType<typeof sql.reserve>> | undefined
  try {
    lock = await sql.reserve()
    await lock.unsafe(`SET lock_timeout = '${LOCK_WAIT}'`)
    await lock.unsafe(`SET statement_timeout = '${LOCK_WAIT_STATEMENT_TIMEOUT}'`)
    try {
      await lock`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_CUTOVER_SWEEP_LOCK_KEY}::int)`
    } catch (err) {
      throw new Error(
        `${TAG} another replica holds the cutover-sweep lock and did not release it within ${LOCK_WAIT}${
          pgCode(err) ? ` [SQLSTATE ${pgCode(err)}]` : ''
        }. Nothing was read or written; the next boot retries.`,
        { cause: err },
      )
    }
    await lock.unsafe(`SET statement_timeout = '${POOL_STATEMENT_TIMEOUT}'`)

    const posture = await readPosture(sql)
    const present = new Set(posture.map((t) => t.relname))
    const missing = RLS_BOOTSTRAP_TABLE_NAMES.filter((t) => !present.has(t))
    if (missing.length > 0) {
      throw new Error(
        `${TAG} bootstrap table(s) ${missing.join(
          ', ',
        )} do not exist. Migrations run immediately before this step and are fatal, so a missing bootstrap table means the schema is not what RLS_BOOTSTRAP_TABLES describes — refusing to sweep an estate this step does not recognise.`,
      )
    }

    const plan = planSweep(posture)
    const sweptVersionBefore = await readSweptVersion(sql)

    if (sweptVersionBefore >= RLS_CUTOVER_SWEEP_VERSION) {
      console.warn(
        `${TAG} NOT re-run — seed_state '${RLS_CUTOVER_SWEEP_SEED_NAME}' is already at v${sweptVersionBefore} (code v${RLS_CUTOVER_SWEEP_VERSION}) and the rollout owns RLS state from here. ` +
          `Would have disabled ${plan.toDisable.length} table(s): ${plan.toDisable.join(', ') || 'none'}. Changed nothing.`,
      )
      reportContext(plan)
      if (plan.conflicts.length > 0) {
        console.error(
          `${TAG} CONFLICT PRESENT (reported, not acted on — the ledger is current so this run swept nothing): ` +
            `bootstrap table(s) ${plan.conflicts.join(
              ', ',
            )} are RLS-ENABLED and FORCEd. A non-owner is bound by ENABLE alone, so the bearer lookup returns zero rows for every device the moment the runtime connects as the role. ` +
            `Bumping RLS_CUTOVER_SWEEP_VERSION without resolving this will make the next boot refuse (exit ${EXIT_SWEEP_CONFLICT}).`,
        )
      }
      return
    }

    if (plan.conflicts.length > 0) throw new SweepConflictError(plan.conflicts, 'read before the transaction')

    const applied = await commitSweep(sql, plan)

    try {
      progress.committed = true
      progress.txStarted = false
      progress.disabled = applied.disabled.length
      console.warn(
        `${TAG} APPLIED (seed_state '${RLS_CUTOVER_SWEEP_SEED_NAME}' v${sweptVersionBefore} → v${RLS_CUTOVER_SWEEP_VERSION}). ` +
          `RLS disabled on ${applied.disabled.length} table(s) — ${describePlan({ ...plan, toDisable: applied.disabled })}.`,
      )
      if (applied.skippedNewlyForced.length > 0) {
        console.warn(
          `${TAG} skipped ${applied.skippedNewlyForced.join(
            ', ',
          )} — FORCEd by a phase between the plan and the lock, so the rollout owns them. This step never disables a FORCEd table.`,
        )
      }
      reportContext(plan)
      await verify(sql)
      progress.verified = true
    } catch (err) {
      throw new Error(`${TAG} the run COMMITTED and then failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      })
    }
  } finally {
    if (lock) {
      await lock`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_CUTOVER_SWEEP_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      lock.release()
    }
    await sql.end({ timeout: 5 }).catch(() => undefined)
  }
}

async function main(): Promise<void> {
  if (process.env.TOKENSCOPE_RLS_CUTOVER_SWEEP !== 'true') {
    console.warn(
      `${TAG} dormant — set TOKENSCOPE_RLS_CUTOVER_SWEEP=true to run the one-time cutover DISABLE sweep (docs/design/rls-enforcement.md §7, §9 step 0). Nothing was read or written.`,
    )
    return
  }

  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error(`${TAG} TOKENSCOPE_RLS_CUTOVER_SWEEP=true but DATABASE_URL is not set — nothing to sweep`)
  }
  for (const table of RLS_BOOTSTRAP_TABLE_NAMES) assertSafeIdentifier(table, 'bootstrap table')

  let deadline: NodeJS.Timeout | undefined
  const budget = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => {
      reject(
        new Error(
          `${TAG} BUDGET EXCEEDED: the sweep did not finish within ${
            SWEEP_BUDGET_MS / 1000
          }s and was stopped so it could exit with a code entrypoint.sh understands, rather than being SIGKILLed by the platform's start probe. Boot continues; the line below says whether the next boot retries — this message cannot know, because the deadline can land either side of the COMMIT.`,
        ),
      )
    }, SWEEP_BUDGET_MS)
  })
  try {
    await Promise.race([run(url), budget])
  } finally {
    if (deadline) clearTimeout(deadline)
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  console.error(`${TAG} ${progressLine()}`)
  if (isSweepConflict(err)) process.exit(EXIT_SWEEP_CONFLICT)
  if (progress.verified) {
    console.error(
      `${TAG} the sweep COMMITTED and VERIFIED before this failure, so the cutover itself is complete — only the cleanup after it did not finish. Nothing to resolve; the next boot reports and changes nothing.`,
    )
    process.exit(0)
  }
  if (progress.committed || progress.writesIssued) {
    console.error(
      `${TAG} THE LEDGER MAY BE STAMPED, SO DO NOT ASSUME THE NEXT BOOT RETRIES. ` +
        (progress.committed
          ? `The transaction COMMITTED, so seed_state '${RLS_CUTOVER_SWEEP_SEED_NAME}' is at v${RLS_CUTOVER_SWEEP_VERSION} and every later boot takes the report-only branch and exits 0.`
          : `Every write had been ISSUED and only the COMMIT was outstanding, so it may or may not have committed — a deadline can land while Postgres is finishing the COMMIT, and the client is told nothing either way.`) +
        ' Read the posture (/api/v1/admin/diagnostics/rls-posture), resolve what the lines above name, then bump RLS_CUTOVER_SWEEP_VERSION in scripts/rls-roles.ts and ship it — a restart alone changes nothing.',
    )
    process.exit(EXIT_COMMITTED_THEN_FAILED)
  }
  process.exit(1)
})
