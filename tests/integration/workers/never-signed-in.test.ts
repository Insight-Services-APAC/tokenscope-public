// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { WORKERS } from '../../../server/workers/registry'
import { resolveOrCreateTeammate } from '../../../server/auth/jit-teammate'
import { runReconciliationGap } from '../../../server/workers/reconciliation-gap'

const CANNOT_RUN_HERE: Record<string, string> = {
  'azure-monitor-read': 'NUXT_AZURE_MONITOR_ENDPOINT not set',
}

let t: TestDb
const id = { region: '', root: '', unit: '', project: '', user: '', providerOnly: '', enrolled: '', standIn: '' }
const ran: Record<string, string | null> = {}

async function person(
  email: string,
  oid: string,
  opts: { signedIn: boolean; provisional?: boolean },
): Promise<string> {
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, provisional, signed_in_at, source)
    VALUES (${oid}, ${email}, ${email}, ${id.region}::uuid, ${id.unit}::uuid, ${opts.provisional ?? false},
            CASE WHEN ${opts.signedIn} THEN now() - interval '40 days' END, 'directory')
    RETURNING id::text AS id`
  return row!.id
}

async function providerMonth(teammateId: string): Promise<void> {
  await t.client`
    INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source, pulled_at)
    VALUES (${teammateId}::uuid, date_trunc('month', now() AT TIME ZONE 'UTC')::date, 'claude-code', 0, 0, 100,
            'anthropic-analytics-api', ${id.region}::uuid, ${id.unit}::uuid, ${id.unit}::uuid,
            'ingest-snapshot', now() - interval '1 hour')`
}

async function deviceWithSession(
  teammateId: string,
  state: 'confirmed' | 'provisional',
  claimedEmail: string | null,
  usd: number,
): Promise<void> {
  const [ia] = await t.client<{ instance_id: string }[]>`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, attestation_state, identity_state, claimed_email)
    VALUES (gen_random_uuid(), ${'p-' + teammateId}, ${teammateId}::uuid, 'claude-code',
            ${id.region}::uuid, ${id.unit}::uuid, 'unassigned', ${state}, ${claimedEmail})
    RETURNING instance_id::text AS instance_id`
  await t.client`
    INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
       fidelity_tier, cost_basis, ts_event, ts_recorded, claude_session_id, identity_state, billing_lane)
    VALUES (${ia!.instance_id}::uuid, ${teammateId}::uuid, ${id.region}::uuid, ${id.unit}::uuid,
            'claude-code', 'claude-sonnet-4-5', 'output', 1000, ${usd}, 'tier-1', 'estimated',
            date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '1 minute',
            now() - interval '1 hour', gen_random_uuid()::text, ${state}, 'provider-billed')`
}

const neverSignedIn = () => [id.providerOnly, id.enrolled, id.standIn]

async function inboxFor(teammateId: string): Promise<string[]> {
  const rows = await t.client<{ category: string }[]>`
    SELECT category FROM inbox_item WHERE recipient_teammate_id = ${teammateId}::uuid ORDER BY category`
  return rows.map((r) => r.category)
}

async function usageOf(teammateId: string): Promise<number> {
  const [row] = await t.client<{ usd: string }[]>`
    SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage WHERE teammate_id = ${teammateId}::uuid`
  return Number(row!.usd)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [region] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('p2', 'P2 region') RETURNING id::text AS id`
  id.region = region!.id
  const [root] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${id.region}::uuid, 'p2'::ltree, 'default', 'P2 (default)', 'bu', true) RETURNING id::text AS id`
  id.root = root!.id
  const [unit] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${id.region}::uuid, ${id.root}::uuid, 'p2.bu'::ltree, 'p2-bu', 'P2 unit', 'bu', true)
    RETURNING id::text AS id`
  id.unit = unit!.id

  id.user = await person('user@p2.test', 'oid-p2-user', { signedIn: true })
  await providerMonth(id.user)
  await deviceWithSession(id.user, 'confirmed', null, 10)
  await t.client`UPDATE teammate SET device_confirmed_at = now() - interval '40 days' WHERE id = ${id.user}::uuid`

  id.providerOnly = await person('provider-only@p2.test', 'oid-p2-provider-only', { signedIn: false })
  await providerMonth(id.providerOnly)

  id.enrolled = await person('enrolled@p2.test', 'oid-p2-enrolled', { signedIn: false })
  await providerMonth(id.enrolled)
  id.standIn = await person('enrolled@p2.test', 'provisional:p2-stand-in', { signedIn: false, provisional: true })
  await deviceWithSession(id.standIn, 'provisional', 'enrolled@p2.test', 10)

  for (const worker of WORKERS) {
    try {
      await worker.run(t.db)
      ran[worker.name] = null
    } catch (err) {
      ran[worker.name] = String((err as Error).message ?? err).split('\n')[0]!.slice(0, 200)
    }
  }
}, 240_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('rule P2: every registered worker, with people who never signed in', () => {
  it('every worker ran, or is named with the reason it cannot run here', () => {
    const failed = Object.fromEntries(Object.entries(ran).filter(([, err]) => err !== null))
    expect(Object.keys(failed).sort(), JSON.stringify(failed, null, 2)).toEqual(Object.keys(CANNOT_RUN_HERE).sort())
    for (const [name, reason] of Object.entries(CANNOT_RUN_HERE)) expect(failed[name], name).toContain(reason)
    expect(Object.keys(ran).sort()).toEqual(WORKERS.map((w) => w.name).sort())
  })

  it('the control: a person who signed in gets inbox items for this usage', async () => {
    expect((await inboxFor(id.user)).length).toBeGreaterThan(0)
  })

  it('no inbox item for anyone who never signed in', async () => {
    for (const teammateId of neverSignedIn()) expect(await inboxFor(teammateId), teammateId).toEqual([])
  })

  it('no audit row about, or in the name of, anyone who never signed in', async () => {
    const rows = await t.client<{ event_type: string; actor_system: string | null }[]>`
      SELECT event_type, actor_system FROM audit_event
       WHERE actor_teammate_id = ANY(${neverSignedIn()}::uuid[])
          OR (subject_kind = 'teammate' AND subject_id = ANY(${neverSignedIn()}::uuid[]))`
    expect([...rows]).toEqual([])
  })

  it('no rest-of-day row for anyone who never signed in', async () => {
    const [row] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM unaccounted_usage WHERE teammate_id = ANY(${neverSignedIn()}::uuid[])`
    expect(Number(row!.n)).toBe(0)
  })

  it('their spend is still in the company total and in their Business Unit, counted once', async () => {
    expect(await usageOf(id.providerOnly)).toBe(100)
    expect(await usageOf(id.enrolled)).toBe(100)
    expect(await usageOf(id.standIn)).toBe(0)
    const [unit] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage_current
       WHERE cost_owning_unit_id = ${id.unit}::uuid
         AND teammate_id = ANY(${[id.providerOnly, id.enrolled]}::uuid[])`
    expect(Number(unit!.usd)).toBe(200)
  })

  it('the people picker lists only people who have signed in', async () => {
    const { default: picker } = await import('../../../server/api/v1/pickers/teammates.get')
    const { routeEvent } = await import('../helpers/route-event')
    const session = {
      teammateId: id.user,
      email: 'user@p2.test',
      displayName: 'user',
      role: 'developer',
      regionId: id.region,
      orgPath: 'p2.bu',
      issuedAt: new Date().toISOString(),
    } as never
    const res = (await picker(routeEvent({ method: 'GET', session, query: { q: 'p2.test' } }) as never)) as {
      teammates: { email: string }[]
    }
    expect(res.teammates.map((p) => p.email)).toEqual(['user@p2.test'])
  })
})

describe('rule P1/P2: the first sign-in', () => {
  it('makes the person a user: their days become taggable, their total does not move, and the next run reaches them', async () => {
    const totalBefore = await usageOf(id.providerOnly)

    const resolved = await resolveOrCreateTeammate(t.db, {
      oid: 'oid-p2-provider-only',
      email: 'provider-only@p2.test',
      name: 'Provider Only',
    })
    expect(resolved.teammateId).toBe(id.providerOnly)
    expect(resolved.created).toBe(false)

    const [facts] = await t.client<{ signed_in: boolean; rows: string; queued: boolean }[]>`
      SELECT (SELECT signed_in_at IS NOT NULL FROM teammate WHERE id = ${id.providerOnly}::uuid) AS signed_in,
             (SELECT COUNT(*) FROM unaccounted_usage WHERE teammate_id = ${id.providerOnly}::uuid)::text AS rows,
             EXISTS (SELECT 1 FROM usage_rollup_refresh WHERE teammate_id = ${id.providerOnly}::uuid) AS queued`
    expect(facts!.signed_in).toBe(true)
    expect(Number(facts!.rows)).toBe(1)
    expect(facts!.queued).toBe(true)
    expect(await usageOf(id.providerOnly)).toBe(totalBefore)

    await resolveOrCreateTeammate(t.db, { oid: 'oid-p2-provider-only', email: 'provider-only@p2.test' })
    const [again] = await t.client<{ rows: string }[]>`
      SELECT COUNT(*)::text AS rows FROM unaccounted_usage WHERE teammate_id = ${id.providerOnly}::uuid`
    expect(Number(again!.rows)).toBe(1)

    await runReconciliationGap(t.db)
    expect((await inboxFor(id.providerOnly)).length).toBeGreaterThan(0)
    expect(await inboxFor(id.enrolled)).toEqual([])
  })
})

describe('the admin people lists tell the two kinds apart', () => {
  const adminSession = () =>
    ({
      teammateId: id.user,
      email: 'user@p2.test',
      displayName: 'user',
      role: 'platform-admin',
      regionId: id.region,
      orgPath: 'p2.bu',
      issuedAt: new Date().toISOString(),
    }) as never

  it('the region people list: a field per person, and a filter both totals honour', async () => {
    const { default: list } = await import('../../../server/api/v1/admin/teammates.get')
    const { routeEvent } = await import('../helpers/route-event')
    const call = async (uses?: string) =>
      (await list(
        routeEvent({ method: 'GET', session: adminSession(), query: { region: id.region, ...(uses ? { uses } : {}) } }) as never,
      )) as { teammates: { email: string; uses_tokenscope: boolean }[]; total: number; unfiltered_total: number; uses: string }

    const everyone = await call()
    expect(everyone.uses).toBe('all')
    const kindByEmail = Object.fromEntries(everyone.teammates.map((p) => [p.email, p.uses_tokenscope]))
    expect(kindByEmail['user@p2.test']).toBe(true)
    expect(kindByEmail['provider-only@p2.test']).toBe(true)
    expect(everyone.teammates.filter((p) => p.email === 'enrolled@p2.test').map((p) => p.uses_tokenscope)).toEqual([
      false,
      false,
    ])

    const users = await call('signed-in')
    expect(users.teammates.map((p) => p.email).sort()).toEqual(['provider-only@p2.test', 'user@p2.test'])
    expect(users.total).toBe(2)
    expect(users.unfiltered_total).toBe(2)

    const fromReports = await call('not-signed-in')
    expect(fromReports.teammates.every((p) => !p.uses_tokenscope)).toBe(true)
    expect(fromReports.teammates.map((p) => p.email)).not.toContain('user@p2.test')
    expect(users.total + fromReports.total).toBe(everyone.total)
  })

  it('the users list: the same field and filter', async () => {
    const { default: list } = await import('../../../server/api/v1/admin/users/index.get')
    const { routeEvent } = await import('../helpers/route-event')
    const call = async (uses?: string) =>
      (await list(
        routeEvent({ method: 'GET', session: adminSession(), query: { region: id.region, ...(uses ? { uses } : {}) } }) as never,
      )) as { users: { email: string; usesTokenscope: boolean }[]; total: number }
    const everyone = await call()
    const users = await call('signed-in')
    const fromReports = await call('not-signed-in')
    expect(users.users.every((p) => p.usesTokenscope)).toBe(true)
    expect(fromReports.users.every((p) => !p.usesTokenscope)).toBe(true)
    expect(users.total + fromReports.total).toBe(everyone.total)
    expect(users.users.map((p) => p.email)).toContain('user@p2.test')
  })
})
