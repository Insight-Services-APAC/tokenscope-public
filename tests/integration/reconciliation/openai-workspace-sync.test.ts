// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createOpenAiShim } from '../../../tools/synthetic-openai-api/server.js'
import {
  failIfNoOpenAiWorkspaceRead,
  runOpenAiWorkspaceSync,
} from '../../../server/workers/openai-workspace-sync'
import { createOpenAiWorkspaceClient } from '../../../server/reconciliation/openai/client'
import { persistOpenAiWorkspaceSlice } from '../../../server/reconciliation/openai/workspace-slice'
import { deriveRunWarnings, partlyFailedSql } from '../../../server/reconciliation/run-warnings'
import { getWorker } from '../../../server/workers/registry'
import { dispatchWorker } from '../../../server/workers/dispatch'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const usd = '9a1e0000-0000-4000-8000-000000000002'
const credits = '9a1e0000-0000-4000-8000-000000000001'
const ids = {
  region: '9a1e0000-0000-4000-8000-000000000010',
  unit: '9a1e0000-0000-4000-8000-000000000011',
  enrolled: '9a1e0000-0000-4000-8000-000000000012',
  unenrolled: '9a1e0000-0000-4000-8000-000000000013',
  usd: '9a1e0000-0000-4000-8000-000000000014',
  credits: '9a1e0000-0000-4000-8000-000000000015',
  provisional: '9a1e0000-0000-4000-8000-000000000016',
}
const retiredUser = 'user-synthetic-departed'
const servers: Server[] = []
let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  const client = t.client
  await client`insert into region (id, code, display_name) values (${ids.region},'test','Test')`
  await client`insert into org_unit (id, region_id, path, code, display_name, unit_type)
    values (${ids.unit},${ids.region},'test.services','test-services','Test Services','bu')`
  await client`insert into teammate (id, entra_oid, email, region_id, org_unit_id, signed_in_at, provisional)
    values
    (${ids.enrolled}, ${randomUUID()}, 'enrolled@example.test', ${ids.region}, ${ids.unit}, now(), false),
    (${ids.unenrolled}, ${randomUUID()}, 'unenrolled@example.test', ${ids.region}, ${ids.unit}, null, false),
    (${ids.provisional}, 'provisional:fixture', 'enrolled@example.test', ${ids.region}, ${ids.unit}, null, true)`
  await client`insert into provider_enterprise
    (id, provider, external_id, display_name, reconciliation_mode, credential_secret_name, openai_billing_plan)
    values
    (${ids.usd}, 'openai', ${usd}, 'OpenAI USD', 'reconciled', 'openai-test', 'enterprise-usd'),
    (${ids.credits}, 'openai', ${credits}, 'OpenAI credits', 'reconciled', 'openai-test', 'enterprise-credits')`
  await client`insert into openai_workspace_user
    (connection_id, provider_user_id, teammate_id, active_member, last_seen_at)
    values (${ids.usd}, ${retiredUser}, ${ids.enrolled}, true, '2026-12-09')`
}, 120_000)

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
        }),
    ),
  )
})
afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

async function serve(options: Record<string, string> = {}) {
  const key = randomUUID()
  vi.stubEnv('NUXT_OPENAI_ADMIN_KEY_OPENAI_TEST', key)
  const server = createOpenAiShim({
    OPENAI_SHIM_ADMIN_KEY: key,
    OPENAI_SHIM_FIRST_DAY: '2026-12-10',
    ...options,
  })
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('OpenAI test shim needs a TCP address.')
  return `http://127.0.0.1:${address.port}`
}

const window = { startingAt: '2026-12-10', endingAt: '2026-12-12', pageSize: 1 }
const code = 'CODEX_CLI'

async function read(connection: string, user: string, day = window.startingAt) {
  const [row] = await t.client`select credits, cost_usd, estimated_cost_usd, uncached_input_tokens
    from openai_workspace_daily_usage
    where connection_id = ${connection} and usage_day = ${day} and provider_user_id = ${user} and client_id = ${code}`
  return row
}

it('keeps native measures separate, paginates the complete slice and preserves stable verified members', async () => {
  const baseUrl = await serve()
  const afterPersist = vi.fn(async () => undefined)
  const result = await runOpenAiWorkspaceSync(t.db, {
    ...window,
    baseUrl,
    now: new Date('2026-12-12T01:00:00Z'),
    afterPersist,
  })
  expect(result).toMatchObject({ workspaces: 2, daysWritten: 4, failures: [] })
  expect(afterPersist).toHaveBeenCalledTimes(2)
  expect(await read(ids.usd, 'user-synthetic-usd-01')).toEqual({
    credits: null,
    cost_usd: '0.25',
    estimated_cost_usd: null,
    uncached_input_tokens: '1200',
  })
  expect(await read(ids.credits, 'user-synthetic-credits-01')).toEqual({
    credits: '4',
    cost_usd: null,
    estimated_cost_usd: '0.25',
    uncached_input_tokens: null,
  })
  expect(await read(ids.usd, '')).toMatchObject({ cost_usd: '0.4375' })
  expect(await read(ids.usd, 'user-synthetic-usd-01', '2026-12-11')).toMatchObject({
    cost_usd: '0',
  })
  expect(await read(ids.usd, 'user-synthetic-usd-03')).toMatchObject({ cost_usd: null })
  const roster =
    await t.client`select provider_user_id, teammate_id, active_member from openai_workspace_user
    where connection_id = ${ids.usd} order by provider_user_id`
  expect(roster).toEqual([
    { provider_user_id: retiredUser, teammate_id: ids.enrolled, active_member: false },
    { provider_user_id: 'user-synthetic-usd-01', teammate_id: ids.enrolled, active_member: true },
    { provider_user_id: 'user-synthetic-usd-02', teammate_id: ids.unenrolled, active_member: true },
    { provider_user_id: 'user-synthetic-usd-03', teammate_id: null, active_member: true },
  ])
  await t.client`update teammate set email = 'renamed@example.test' where id = ${ids.enrolled}`
  const corrected = await serve({ OPENAI_SHIM_REVISION: 'corrected' })
  expect(
    await runOpenAiWorkspaceSync(t.db, {
      ...window,
      externalOrgId: usd,
      baseUrl: corrected,
      now: new Date('2026-12-12T02:00:00Z'),
      afterPersist,
    }),
  ).toMatchObject({ workspaces: 1, daysWritten: 2, failures: [] })
  expect(await read(ids.usd, 'user-synthetic-usd-01')).toMatchObject({ cost_usd: '0.375' })
  expect(await read(ids.credits, 'user-synthetic-credits-01')).toMatchObject({ credits: '4' })
  const [stable] = await t.client`select teammate_id from openai_workspace_user
    where connection_id = ${ids.usd} and provider_user_id = 'user-synthetic-usd-01'`
  expect(stable?.teammate_id).toBe(ids.enrolled)
})

it('retains the last complete slice on a failed continuation', async () => {
  const baseline = await serve()
  const afterPersist = vi.fn(async () => undefined)
  await runOpenAiWorkspaceSync(t.db, {
    ...window,
    externalOrgId: usd,
    baseUrl: baseline,
    now: new Date('2026-12-12T03:00:00Z'),
    afterPersist,
  })
  const before = await read(ids.usd, 'user-synthetic-usd-01')
  const failing = await serve({
    OPENAI_SHIM_REVISION: 'corrected',
    OPENAI_SHIM_USAGE_FAILURE: 'continuation',
  })
  const result = await runOpenAiWorkspaceSync(t.db, {
    ...window,
    externalOrgId: usd,
    baseUrl: failing,
    now: new Date('2026-12-12T04:00:00Z'),
    afterPersist,
  })
  expect(result).toEqual({
    workspaces: 1,
    daysWritten: 0,
    rowsWritten: 0,
    daysKeptPreviousPlan: 0,
    daysMissingClientBreakdown: 0,
    identityConflicts: 0,
    failures: [{ connectionId: ids.usd, category: 'provider-unavailable', httpStatus: 500 }],
    partsFailed: 1,
  })
  expect(() => failIfNoOpenAiWorkspaceRead(result)).toThrow(/provider-unavailable \(HTTP 500\)/)
  expect(await read(ids.usd, 'user-synthetic-usd-01')).toEqual(before)
  expect(afterPersist).toHaveBeenCalledTimes(1)
})

it('keeps imported days and native units when a connection changes plan', async () => {
  const baseUrl = await serve()
  const afterPersist = vi.fn(async () => undefined)
  const opts = { ...window, baseUrl, externalOrgId: usd, afterPersist }
  await runOpenAiWorkspaceSync(t.db, { ...opts, now: new Date('2026-12-12T05:00:00Z') })
  const before = await read(ids.usd, 'user-synthetic-usd-01')
  await t.client`update provider_enterprise set openai_billing_plan = 'enterprise-credits' where id = ${ids.usd}`
  try {
    const result = await runOpenAiWorkspaceSync(t.db, {
      ...opts,
      now: new Date('2026-12-12T06:00:00Z'),
    })
    expect(result).toMatchObject({
      workspaces: 1,
      daysWritten: 0,
      rowsWritten: 0,
      failures: [{ connectionId: ids.usd, category: 'plan-mismatch' }],
    })
    expect(await read(ids.usd, 'user-synthetic-usd-01')).toEqual(before)
    expect(afterPersist).toHaveBeenCalledTimes(1)
    const days =
      await t.client`select distinct billing_plan from openai_workspace_usage_day where connection_id = ${ids.usd}`
    expect(days).toEqual([{ billing_plan: 'enterprise-usd' }])
  } finally {
    await t.client`update provider_enterprise set openai_billing_plan = 'enterprise-usd' where id = ${ids.usd}`
  }
})

it('keeps a partial pull visible when another configured workspace has no credential', async () => {
  const baseUrl = await serve()
  await t.client`update provider_enterprise set credential_secret_name = 'openai-unavailable' where id = ${ids.credits}`
  try {
    const result = await runOpenAiWorkspaceSync(t.db, {
      ...window,
      baseUrl,
      now: new Date('2026-12-12T07:00:00Z'),
    })
    expect(failIfNoOpenAiWorkspaceRead(result)).toMatchObject({
      workspaces: 2,
      daysWritten: 2,
      failures: [{ connectionId: ids.credits, category: 'configuration' }],
      partsFailed: 1,
      conditions: {
        openaiPartialPull: { severity: 'warning', count: 1, reason: 'configuration' },
      },
    })
    expect(deriveRunWarnings(result)).toEqual(['1 part(s) of the run failed'])
    const [run] = await t.db.execute<{ partly: boolean }>(sql`SELECT ${partlyFailedSql(sql`${JSON.stringify(result)}::text::jsonb`)} AS partly`)
    expect(run!.partly).toBe(true)
  } finally {
    await t.client`update provider_enterprise set credential_secret_name = 'openai-test' where id = ${ids.credits}`
  }
})

it('records an all-failed OpenAI worker run as a failure in the Admin run ledger', async () => {
  vi.stubEnv('NUXT_OPENAI_ADMIN_KEY_OPENAI_TEST', undefined)
  const worker = getWorker('openai-workspace-sync')!
  const db = Object.assign(t.db, { $client: t.client })
  await expect(
    dispatchWorker(db, worker, { startingAt: window.startingAt, endingAt: window.endingAt }),
  ).rejects.toThrow('2 failure(s): configuration')
  const [run] =
    await t.client`select status, error from worker_run where worker_name = 'openai-workspace-sync'`
  expect(run).toEqual({
    status: 'failure',
    error: 'No OpenAI workspace usage could be read: 2 failure(s): configuration.',
  })
})

it('preserves the last complete day when provider usage has totals without a client breakdown', async () => {
  const baseUrl = await serve()
  const adminKey = process.env.NUXT_OPENAI_ADMIN_KEY_OPENAI_TEST!
  const client = createOpenAiWorkspaceClient({ workspaceId: credits, baseUrl, adminKey })
  const start = new Date('2026-12-10T00:00:00Z')
  const end = new Date('2026-12-12T00:00:00Z')
  const [roster, userRows, workspaceRows] = await Promise.all([
    client.readMembers(),
    client.readUsage(start, end),
    client.readUsage(start, end, { group: 'workspace' }),
  ])
  const connection = {
    id: ids.credits,
    externalId: credits,
    credentialSecretName: 'openai-test',
    billingPlan: 'enterprise-credits' as const,
  }
  const days = ['2026-12-10', '2026-12-11']
  const firstImport = await persistOpenAiWorkspaceSlice(t.db, {
    connection,
    days,
    roster,
    userRows,
    workspaceRows: workspaceRows.map((row) => ({
      ...row,
      totals: { ...row.totals, credits: 999 },
    })),
    pulledAt: new Date('2026-12-12T08:00:00Z'),
  })
  expect(firstImport).toMatchObject({ daysWritten: 2, daysMissingClientBreakdown: 0 })
  const previous = await read(ids.credits, 'user-synthetic-credits-01')
  const incomplete = await persistOpenAiWorkspaceSlice(t.db, {
    connection,
    days,
    roster,
    workspaceRows,
    userRows: userRows.map((row) => ({ ...row, clients: [] })),
    pulledAt: new Date('2026-12-12T09:00:00Z'),
  })
  expect(incomplete).toMatchObject({ daysWritten: 1, daysMissingClientBreakdown: 1 })
  expect(await read(ids.credits, 'user-synthetic-credits-01')).toEqual(previous)
})
