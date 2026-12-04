import { createDbClient } from './connect'
import type { BootDb } from './boot-sql'
import {
  GATE_TAG as TAG,
  assertRuntimeRlsSafe,
  bypassReasons,
  identityMismatch,
  readBindingPrivileges,
  readServerIdentity,
} from './rls-binding'

const EXIT_UNSAFE = 6

const CONNECT_TIMEOUT_S = 10
const STATEMENT_TIMEOUT = '10s'

const GATE_BUDGET_MS = Number(process.env.TOKENSCOPE_RLS_GATE_BUDGET_MS) || 25_000

async function main(): Promise<void> {
  // why(rls): refusing to boot keeps the previous revision serving; booting as the non-owner over RLS-enabled bootstrap tables silently stops every device.
  const configured = process.env.TOKENSCOPE_APP_DATABASE_URL?.trim()
  if (!configured) {
    console.warn(
      `${TAG} dormant — TOKENSCOPE_APP_DATABASE_URL is unset, so the runtime connects as the owner and no binding precondition applies. Nothing read.`,
    )
    return
  }
  const ownerUrl = process.env.DATABASE_URL?.trim()
  if (!ownerUrl) {
    throw new Error(
      `${TAG} TOKENSCOPE_APP_DATABASE_URL is set but DATABASE_URL is not, so the binding precondition cannot be checked. Refusing to start rather than binding the runtime to the role unchecked.`,
    )
  }

  const opts = {
    max: 1,
    idle_timeout: 5,
    connect_timeout: CONNECT_TIMEOUT_S,
    connection: { TimeZone: 'UTC', statement_timeout: STATEMENT_TIMEOUT },
  } as const
  const sql = createDbClient(ownerUrl, opts)
  const appSql = createDbClient(configured, opts)
  let budget: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      checkBinding(sql, appSql),
      new Promise<never>((_resolve, reject) => {
        budget = setTimeout(
          () =>
            reject(
              new Error(
                `${TAG} the binding check did not finish within ${GATE_BUDGET_MS / 1000}s. Refusing to start: an unchecked precondition is not a passed one.`,
              ),
            ),
          GATE_BUDGET_MS,
        )
      }),
    ])
  } finally {
    if (budget) clearTimeout(budget)
    await Promise.all([
      sql.end({ timeout: 5 }).catch(() => undefined),
      appSql.end({ timeout: 5 }).catch(() => undefined),
    ])
  }
}

async function checkBinding(sql: BootDb, appSql: BootDb): Promise<void> {
  await assertRuntimeRlsSafe(sql)

  const owner = await readServerIdentity(sql)
  let app: Awaited<ReturnType<typeof readServerIdentity>>
  try {
    app = await readServerIdentity(appSql)
  } catch (err) {
    throw new Error(
      `${TAG} REFUSING TO START — the posture is safe, but TOKENSCOPE_APP_DATABASE_URL could not be queried, and that is the url Nitro is about to bind to. ` +
        `Certifying the owner's view of a database the runtime cannot reach would be a false guarantee. Cause: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    )
  }

  const bypasses = bypassReasons(await readBindingPrivileges(appSql), app.user)
  if (bypasses.length > 0) {
    throw new Error(
      `${TAG} REFUSING TO START — the runtime credential authenticates, but the role it authenticates as is NOT SUBJECT to row-level security:\n` +
        bypasses.map((r) => `  · ${r}`).join('\n') +
        '\nBinding to it would report a successful cutover and leave every policy inert — the exact state this enablement exists to end. ' +
        'Provisioning creates the role without these attributes; a role that has them was created or altered outside it. Fix the role, then re-deploy.',
    )
  }

  const differences = identityMismatch(owner, app)
  if (differences.length > 0) {
    throw new Error(
      `${TAG} REFUSING TO START — the posture was checked on DATABASE_URL, but TOKENSCOPE_APP_DATABASE_URL reaches a DIFFERENT database: ${differences.join('; ')}. ` +
        'The gate would be certifying an estate the runtime never touches. Point both at the same server and database, then re-deploy.',
    )
  }
  console.warn(
    `${TAG} both urls agree on database name, listener address and port ('${owner.database}' at ${owner.address}:${owner.port}) — the owner connecting as '${owner.user}', the runtime as '${app.user}'. ` +
      'Each server was asked separately, so this is agreement between two answers rather than one atomic observation; it rules out the wrong-database case and is not a proof of cluster identity. ' +
      'The runtime role is neither SUPERUSER nor BYPASSRLS and owns no table in public, so the policies will actually bind it.',
  )
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(EXIT_UNSAFE)
  })
