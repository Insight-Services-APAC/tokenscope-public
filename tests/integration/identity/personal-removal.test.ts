// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  personalRemovalStatus,
  removalConditions,
  removalWindow,
  runPersonalFieldRemoval,
} from '../../../server/identity/personal-removal'
import {
  restoreRemovedByEmail,
  restoreRemovedByOid,
  restoreRemovedFromRoster,
  restoreRemovedPeople,
} from '../../../server/identity/removed-person'
import { createBillTeammatesAndReplay } from '../../../server/reconciliation/placement-bulk'
import { makePlacementStore } from '../../../server/reconciliation/placement-store'
import { resolveTeammateId } from '../../../server/reconciliation/adapters/github-identity'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'
import { captureDirectorySnapshot } from '../../../server/reconciliation/directory-snapshot'
import { ROSTER_LOCK } from '../../../server/reconciliation/roster-lock'

let t: TestDb
let regionId = ''
let unitId = ''
let projectId = ''
let previousKey: string | undefined

const OLD = '2024-01-15T00:00:00Z'
const OPENAI_WORKSPACE = '9a1e0000-0000-4000-8000-000000000091'
const OTHER_OPENAI_WORKSPACE = '9a1e0000-0000-4000-8000-000000000092'
const OPENAI_USER = 'personal-removal-fixture'
const STATUS_OPTS = { enabled: true, retentionMonths: 13 }
const run = (over: Record<string, unknown> = {}) => runPersonalFieldRemoval(t.db, { enabled: true, retentionMonths: 13, ...over })

function useKey(key: string | undefined): void {
  if (key === undefined) delete process.env.NUXT_HMAC_SESSION_KEY
  else process.env.NUXT_HMAC_SESSION_KEY = key
  resetHmacKeyForTests()
}

let seq = 0
async function person(
  over: { oid?: string; email?: string; role?: string; signedIn?: boolean; joinedAt?: string; provisional?: boolean; deviceConfirmed?: boolean } = {},
) {
  seq += 1
  const n = String(seq).padStart(12, '0')
  const id = `9a1e0000-0000-4000-8000-${n}`
  const oid = over.oid ?? (over.provisional ? `provisional:gone-${n}` : `oid-gone-${n}`)
  const email = over.email ?? `gone-${n}@gone.test`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, source, joined_at, signed_in_at,
                          device_confirmed_at, provisional, metadata)
    VALUES (${id}::uuid, ${oid}, ${email}, 'Gone Person', ${over.role ?? 'developer'}, ${regionId}::uuid, ${unitId}::uuid, 'directory',
            ${over.joinedAt ?? OLD}::timestamptz, ${over.signedIn ? OLD : null}::timestamptz,
            ${over.deviceConfirmed ? OLD : null}::timestamptz, ${over.provisional ?? false},
            '{"directory":{"department":"X"},"keep":1}'::jsonb)`
  return { id, oid, email }
}

async function row(id: string) {
  const [r] = await t.client<
    { email: string; display_name: string | null; email_key: string | null; removed: boolean; metadata: Record<string, unknown>; entra_oid: string }[]
  >`SELECT email, display_name, email_key, personal_removed_at IS NOT NULL AS removed, metadata, entra_oid FROM teammate WHERE id = ${id}::uuid`
  return r!
}

async function teammateCount(): Promise<number> {
  return Number((await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM teammate`)[0]!.n)
}

async function freshDirectoryRead() {
  await t.client`DELETE FROM directory_roster_read`
  await t.client`INSERT INTO directory_roster_read (singleton, read_at, users) VALUES (true, now() - interval '1 hour', 1)`
}

async function expectKept(id: string, reason: string) {
  const status = await personalRemovalStatus(t.db, STATUS_OPTS)
  expect(status.kept.find((k) => k.key === reason)?.count, `kept reason ${reason}`).toBe(1)
  expect(status.wouldRemove).toBe(0)
  expect((await run()).removed).toBe(0)
  expect((await row(id)).removed).toBe(false)
}

async function spend(id: string, day: string) {
  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
    VALUES (${id}::uuid, ${day}::date, 'claude-code', 1, 1, 1, 'anthropic-analytics-api')`
}

async function openaiUsage(opts: {
  personId?: string
  workspace?: string
  active?: boolean
  day?: string
  held?: boolean
}) {
  const [connection] = await t.client<{ id: string }[]>`
    INSERT INTO provider_enterprise (provider, external_id, display_name, openai_billing_plan)
    VALUES ('openai', ${opts.workspace ?? OPENAI_WORKSPACE}, 'OpenAI test', 'enterprise-usd')
    RETURNING id::text AS id`
  if (opts.personId) {
    await t.client`INSERT INTO openai_workspace_user
      (connection_id, provider_user_id, teammate_id, active_member, last_seen_at)
      VALUES (${connection!.id}::uuid, ${OPENAI_USER}, ${opts.personId}::uuid, ${opts.active ?? false}, now())`
  }
  if (opts.day) {
    await t.client`INSERT INTO openai_workspace_usage_day (connection_id, usage_day, billing_plan, pulled_at)
      VALUES (${connection!.id}::uuid, ${opts.day}::date, 'enterprise-usd', now())`
    await t.client`INSERT INTO openai_workspace_daily_usage
      (connection_id, usage_day, provider_user_id, client_id, total_tokens, identity_held)
      VALUES (${connection!.id}::uuid, ${opts.day}::date, ${OPENAI_USER}, 'CODEX_CLI', 100, ${opts.held ?? false})`
  }
}

beforeAll(async () => {
  previousKey = process.env.NUXT_HMAC_SESSION_KEY
  useKey(randomBytes(48).toString('base64'))
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (gen_random_uuid(), 'apac', 'APAC')`
  const [rg] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='apac'`
  regionId = rg!.id
  await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (gen_random_uuid(), ${regionId}::uuid, 'apac.digital', 'apac-digital', 'APAC Digital', 'practice', true)`
  const [ou] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='apac-digital'`
  unitId = ou!.id
  const [pr] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PR-GONE', 'h-pr-gone', 'Gone project', 'billable', ${regionId}::uuid, ${unitId}::uuid) RETURNING id::text AS id`
  projectId = pr!.id
}, 180_000)

afterAll(async () => {
  useKey(previousKey)
  await stopTestDb(t)
})

beforeEach(async () => {
  useKey(process.env.NUXT_HMAC_SESSION_KEY)
  await t.client`DELETE FROM provider_enterprise
    WHERE provider = 'openai' AND external_id IN (${OPENAI_WORKSPACE}, ${OTHER_OPENAI_WORKSPACE})`
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM pending_placement`
  await t.client`DELETE FROM report_access_grant`
  await t.client`DELETE FROM cou_owner`
  await t.client`DELETE FROM repo_project_map`
  await t.client`DELETE FROM project_assignment`
  await t.client`DELETE FROM person_default_project`
  await t.client`DELETE FROM inbox_item`
  await t.client`DELETE FROM personal_subscription_declaration`
  await t.client`DELETE FROM instance_attestation`
  await t.client`DELETE FROM teammate_identity_map`
  await t.client`DELETE FROM region_leader`
  await t.client`DELETE FROM directory_roster`
  await t.client`DELETE FROM teammate`
  await freshDirectoryRead()
})

describe('personal field removal', () => {
  it('removes the fields of a person who meets every condition', async () => {
    const p = await person()
    const res = await run()
    expect(res).toMatchObject({ enabled: true, eligible: 1, removed: 1 })
    const r = await row(p.id)
    expect(r.removed).toBe(true)
    expect(r.email).toBe(`removed-${p.id}@removed.invalid`)
    expect(r.display_name).toBeNull()
    expect(r.email_key).toMatch(/^[0-9a-f]{64}$/)
    expect(r.metadata).toEqual({ keep: 1 })
    expect(r.entra_oid).toBe(p.oid)
  })

  it('only counts when it is off', async () => {
    const p = await person()
    expect(await run({ enabled: false })).toMatchObject({ enabled: false, eligible: 1, removed: 0 })
    expect((await row(p.id)).removed).toBe(false)
  })

  it('refuses a window shorter than 12 months', async () => {
    await person()
    expect(await run({ retentionMonths: 6 })).toMatchObject({ refused: 'retention-too-short', removed: 0 })
  })

  it('removes at most the per-run limit', async () => {
    await person()
    await person()
    await person()
    expect((await run({ limit: 2 })).removed).toBe(2)
  })

  it('clears the email chain and the install names of a removed person, and the login mapping', async () => {
    const p = await person()
    await t.client`INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, github_login)
      VALUES (${p.id}::uuid, 'github', 'gone-login', 'login', 'gone-login')`
    await t.client`INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, tool, region_id, org_unit_id,
       attestation_state, identity_state, claimed_email, ts_actual_end)
      VALUES (gen_random_uuid(), ${p.oid}, ${p.email}, ${p.id}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid,
              'unassigned', 'provisional', ${p.email}, now() - interval '1 day')`
    expect((await run()).removed).toBe(1)
    expect((await t.client`SELECT 1 FROM teammate_identity_map WHERE teammate_id = ${p.id}::uuid`).length).toBe(0)
    const [ia] = await t.client<{ principal_email: string | null; claimed_email: string | null }[]>`
      SELECT principal_email, claimed_email FROM instance_attestation WHERE teammate_id = ${p.id}::uuid`
    expect(ia).toEqual({ principal_email: null, claimed_email: null })
  })

  it('clears placement evidence written back for a person after their removal', async () => {
    const p = await person()
    expect((await run()).removed).toBe(1)
    const [cycle] = await t.client<{ id: string }[]>`INSERT INTO placement_check_cycle DEFAULT VALUES RETURNING id::text AS id`
    await t.client`INSERT INTO placement_evidence (teammate_id, gathered_at, cycle_id, lookup, attributes, chain, walk_end)
      VALUES (${p.id}::uuid, now(), ${cycle!.id}::uuid, 'email', ${JSON.stringify({ mail: p.email })}::jsonb, '[]'::jsonb, 'not-in-directory')`
    await run()
    expect((await t.client`SELECT 1 FROM placement_evidence WHERE teammate_id = ${p.id}::uuid`).length).toBe(0)
  })

  it('writes one audit event in the same run, with a count and a cutoff and no email or id', async () => {
    const p = await person()
    expect((await run()).removed).toBe(1)
    const [ev] = await t.client<{ payload: Record<string, unknown>; text: string; actor_system: string }[]>`
      SELECT payload, payload::text AS text, actor_system FROM audit_event
       WHERE event_type = 'personal-fields-removed' ORDER BY ts_recorded DESC LIMIT 1`
    expect(ev!.actor_system).toBe('soft-purge')
    expect(ev!.payload.removed).toBe(1)
    expect(ev!.text).not.toContain(p.email)
    expect(ev!.text).not.toContain(p.id)
    expect(ev!.text).not.toContain('gone.test')
  })
})

describe('who is kept, and the reason it names', () => {
  it('provisional: a placeholder install row', async () => {
    const p = await person({ provisional: true })
    await expectKept(p.id, 'provisional')
  })

  it('stand-in: an unconfirmed install shares the email', async () => {
    const real = await person({ email: 'shared@gone.test' })
    await person({ email: 'shared@gone.test', provisional: true })
    await expectKept(real.id, 'stand-in')
  })

  it('role: a role other than developer', async () => {
    const p = await person({ role: 'admin' })
    await expectKept(p.id, 'role')
  })

  it('signed-in: has signed in', async () => {
    const p = await person({ signedIn: true })
    await expectKept(p.id, 'signed-in')
  })

  it('device: has a confirmed device', async () => {
    const p = await person({ deviceConfirmed: true })
    await expectKept(p.id, 'device')
  })

  it('recent: joined inside the window', async () => {
    const p = await person({ joinedAt: new Date().toISOString() })
    await expectKept(p.id, 'recent')
  })

  it('directory-read: nobody is removed when no read is recent', async () => {
    const p = await person()
    await t.client`DELETE FROM directory_roster_read`
    await expectKept(p.id, 'directory-read')
  })

  it('directory-read: a read older than 72 hours does not count', async () => {
    const p = await person()
    await t.client`UPDATE directory_roster_read SET read_at = now() - interval '5 days'`
    await expectKept(p.id, 'directory-read')
  })

  it('in-directory: listed in the roster by directory id', async () => {
    const p = await person()
    await t.client`INSERT INTO directory_roster (oid, mail, upn, display_name) VALUES (${p.oid}, 'other@gone.test', 'other@gone.test', 'Gone Person')`
    await expectKept(p.id, 'in-directory')
  })

  it('in-directory: listed in the roster by email', async () => {
    const p = await person()
    await t.client`INSERT INTO directory_roster (oid, mail, upn, display_name) VALUES ('oid-someone-else', ${p.email}, ${p.email}, 'Gone Person')`
    await expectKept(p.id, 'in-directory')
  })

  it('in-directory: mapped to a Microsoft 365 account that is still in the roster', async () => {
    const p = await person()
    await t.client`INSERT INTO directory_roster (oid, mail, upn, display_name) VALUES ('oid-mapped-elsewhere', 'moved@gone.test', 'moved@gone.test', 'Gone Person')`
    await t.client`INSERT INTO m365_person_map (ms_user_id, teammate_id) VALUES ('oid-mapped-elsewhere', ${p.id}::uuid)`
    await expectKept(p.id, 'in-directory')
  })

  it('unit-owner: owns a Business Unit', async () => {
    const p = await person()
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unitId}::uuid, ${p.id}::uuid)`
    await expectKept(p.id, 'unit-owner')
  })

  it('report-grant: holds a report grant', async () => {
    const p = await person()
    await t.client`INSERT INTO report_access_grant (teammate_id, permission) VALUES (${p.id}::uuid, 'operational')`
    await expectKept(p.id, 'report-grant')
  })

  it('leader: is a region leader', async () => {
    const p = await person()
    await t.client`INSERT INTO region_leader (region_id, leader_oid, leader_email) VALUES (${regionId}::uuid, ${p.oid}, 'leader@gone.test')`
    await expectKept(p.id, 'leader')
  })

  it('project-role: holds a project role', async () => {
    const p = await person()
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective)
      VALUES (${projectId}::uuid, ${p.id}::uuid, tstzrange(now() - interval '1 day', NULL))`
    await expectKept(p.id, 'project-role')
  })

  it('assignment: has a default project', async () => {
    const p = await person()
    await t.client`INSERT INTO person_default_project (teammate_id, tool, from_day) VALUES (${p.id}::uuid, '*', now()::date)`
    await expectKept(p.id, 'assignment')
  })

  it('open-request: has an unresolved inbox item', async () => {
    const p = await person()
    await t.client`INSERT INTO inbox_item (recipient_teammate_id, category, subject, body)
      VALUES (${p.id}::uuid, 'over-budget', 'open item', '{}'::jsonb)`
    await expectKept(p.id, 'open-request')
  })

  it('live-credential: has an open device', async () => {
    const p = await person()
    await t.client`INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, attestation_state, identity_state, claimed_email)
      VALUES (gen_random_uuid(), ${p.oid}, ${p.id}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid,
              'unassigned', 'provisional', ${p.email})`
    await expectKept(p.id, 'live-credential')
  })

  it('person-record: has a declared subscription', async () => {
    const p = await person()
    await t.client`INSERT INTO personal_subscription_declaration (teammate_id, tool, subscription_type, monthly_cost_usd)
      VALUES (${p.id}::uuid, 'claude-code', 'Claude Max', 100)`
    await expectKept(p.id, 'person-record')
  })

  it('person-record: bound a repository to a project', async () => {
    const p = await person()
    await t.client`INSERT INTO repo_project_map (repo_provider, repo_full_name, project_id, bound_by)
      VALUES ('github', 'acme/removal-fixture', ${projectId}::uuid, ${p.id}::uuid)`
    await expectKept(p.id, 'person-record')
  })

  it('waiting-bill: an unplaced bill is waiting for the email', async () => {
    const p = await person()
    await t.client`INSERT INTO pending_placement (provider, identity_email, tool, date, cost_usd, actual_source)
      VALUES ('anthropic', ${p.email}, 'claude-code', now()::date, 1, 'anthropic-analytics-api')`
    await expectKept(p.id, 'waiting-bill')
  })

  it('a placed bill does not hold the person: only an unplaced one does', async () => {
    const p = await person()
    await t.client`INSERT INTO pending_placement (provider, identity_email, tool, date, cost_usd, actual_source, placed_at)
      VALUES ('anthropic', ${p.email}, 'claude-code', now()::date, 1, 'anthropic-analytics-api', now())`
    const status = await personalRemovalStatus(t.db, STATUS_OPTS)
    expect(status.kept.find((k) => k.key === 'waiting-bill')).toBeUndefined()
  })

  it('recent-usage: has spend inside the window', async () => {
    const p = await person()
    await spend(p.id, new Date().toISOString().slice(0, 10))
    await expectKept(p.id, 'recent-usage')
  })

  it('keeps the fields of an active OpenAI workspace member with no usage', async () => {
    const p = await person()
    await openaiUsage({ personId: p.id, active: true })
    await expectKept(p.id, 'openai-membership')
  })

  it('keeps a departed OpenAI member with recent provider usage even while attribution is held', async () => {
    const p = await person()
    await openaiUsage({ personId: p.id, day: new Date().toISOString().slice(0, 10), held: true })
    await expectKept(p.id, 'recent-usage')
  })

  it('removes fields for a departed OpenAI member with only old usage and keeps the historical link', async () => {
    const p = await person()
    await openaiUsage({ personId: p.id, day: '2024-02-01' })
    await openaiUsage({ workspace: OTHER_OPENAI_WORKSPACE, day: new Date().toISOString().slice(0, 10) })
    expect((await run()).removed).toBe(1)
    expect((await row(p.id)).removed).toBe(true)
    const [link] = await t.client`SELECT teammate_id::text FROM openai_workspace_user
      WHERE provider_user_id = ${OPENAI_USER}`
    expect(link).toEqual({ teammate_id: p.id })
  })

  it('usage from before the window does not hold the person', async () => {
    const p = await person()
    await spend(p.id, '2024-02-01')
    expect((await run()).removed).toBe(1)
    expect((await row(p.id)).removed).toBe(true)
  })

  it('names a reason for every condition and lists each once', () => {
    const keys = removalConditions(removalWindow(13)).map((c) => c.key)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('a row whose key is already held', () => {
  it('is counted under its own reason, not as a removal, and never holds a run slot', async () => {
    const first = await person({ email: 'twice@gone.test' })
    expect((await run()).removed).toBe(1)
    const second = await person({ email: 'twice@gone.test' })
    const other = await person()

    const status = await personalRemovalStatus(t.db, STATUS_OPTS)
    expect(status.kept.find((k) => k.key === 'key-taken')?.count).toBe(1)
    expect(status.wouldRemove).toBe(1)

    expect((await run({ limit: 1 })).removed).toBe(1)
    expect((await row(other.id)).removed).toBe(true)
    expect((await row(second.id)).removed).toBe(false)
    expect((await row(first.id)).removed).toBe(true)
  })
})

describe('the lock re-check', () => {
  it('keeps a person who gains usage after they were picked and before the lock', async () => {
    const p = await person()
    const dialect = new PgDialect()
    let fired = false
    const injecting = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop !== 'transaction') return Reflect.get(target, prop, receiver)
        return (cb: (tx: unknown) => Promise<unknown>) =>
          target.transaction((tx) =>
            cb(
              new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp !== 'execute') return Reflect.get(txTarget, txProp, txReceiver)
                  return async (q: SQL) => {
                    if (!fired && dialect.sqlToQuery(q).sql.includes('FOR UPDATE')) {
                      fired = true
                      await spend(p.id, new Date().toISOString().slice(0, 10))
                    }
                    return txTarget.execute(q)
                  }
                },
              }),
            ),
          )
      },
    }) as TestDb['db']
    const res = await runPersonalFieldRemoval(injecting, { enabled: true, retentionMonths: 13 })
    expect(fired).toBe(true)
    expect(res.eligible).toBe(1)
    expect(res.removed).toBe(0)
    expect((await row(p.id)).removed).toBe(false)
  })
})

describe('a removed person returns', () => {
  async function removed(over: Parameters<typeof person>[0] = {}) {
    const p = await person(over)
    expect((await run()).removed).toBe(1)
    expect((await row(p.id)).removed).toBe(true)
    return p
  }

  it('is restored by the same directory id with the same row', async () => {
    const p = await removed()
    const id = await restoreRemovedByOid(t.db, p.oid, { email: p.email.toUpperCase(), displayName: 'Back Again' })
    expect(id).toBe(p.id)
    expect(await row(p.id)).toMatchObject({ email: p.email, display_name: 'Back Again', email_key: null, removed: false })
    expect(await teammateCount()).toBe(1)
  })

  it('refuses to restore onto an email a live person holds, and says so', async () => {
    const p = await removed()
    await person({ email: p.email, oid: 'oid-live-holder' })
    await expect(restoreRemovedByOid(t.db, p.oid, { email: p.email })).rejects.toMatchObject({ statusCode: 409 })
    expect((await row(p.id)).removed).toBe(true)
  })

  it('is restored by email on a placeholder row, but not on a real directory row when placeholder only', async () => {
    const placeholder = await removed({ oid: 'bill:9a1e0000-0000-4000-8000-0000000000aa', email: 'bill-gone@gone.test' })
    const real = await removed({ email: 'real-gone@gone.test' })
    expect(await restoreRemovedByEmail(t.db, { email: 'real-gone@gone.test' }, 'placeholder-only')).toBeNull()
    expect(await restoreRemovedByEmail(t.db, { email: 'bill-gone@gone.test' }, 'placeholder-only')).toBe(placeholder.id)
    expect((await row(real.id)).removed).toBe(true)
  })

  it('is never restored onto a row that holds a different directory id', async () => {
    const p = await removed({ email: 'reused@gone.test' })
    expect(await restoreRemovedByEmail(t.db, { email: 'reused@gone.test', oid: 'oid-a-different-person' })).toBeNull()
    expect((await row(p.id)).removed).toBe(true)
    expect(await restoreRemovedByEmail(t.db, { email: 'reused@gone.test', oid: p.oid })).toBe(p.id)
  })

  it('is restored by the placement lookup, with no second row', async () => {
    const p = await removed()
    const found = await makePlacementStore(t.db).findTeammateByEmail(p.email, 'Back Again', p.oid)
    expect(found?.id).toBe(p.id)
    expect(await teammateCount()).toBe(1)
  })

  it('is not restored by the placement lookup when the directory id is another person', async () => {
    const p = await removed()
    expect(await makePlacementStore(t.db).findTeammateByEmail(p.email, 'Someone Else', 'oid-someone-else')).toBeNull()
    expect((await row(p.id)).removed).toBe(true)
  })

  it('is restored by the bulk step and skipped as already known', async () => {
    const p = await removed()
    const home = { orgUnitId: unitId, placedVia: 'cost-centre' as const, placed: true, provenance: null, derivedManager: undefined, reason: 'matched' as const }
    await createBillTeammatesAndReplay(t.db, [{ email: p.email, dir: null, home }])
    expect(await teammateCount()).toBe(1)
    expect((await row(p.id)).removed).toBe(false)
  })

  it('is restored in bulk, and a directory id that is another person is not matched', async () => {
    const p = await removed()
    const q = await removed()
    const map = await restoreRemovedPeople(t.db, [
      { email: p.email, displayName: 'Back Again', oid: p.oid },
      { email: q.email, displayName: 'Impostor', oid: 'oid-a-different-person' },
    ])
    expect(map.get(p.email)).toBe(p.id)
    expect(map.has(q.email)).toBe(false)
    expect((await row(q.id)).removed).toBe(true)
  })

  it('is restored when the directory read lists their directory id again', async () => {
    const p = await removed()
    await t.client`INSERT INTO directory_roster (oid, mail, upn, display_name) VALUES (${p.oid}, ${p.email}, ${p.email}, 'Back Again')`
    expect(await restoreRemovedFromRoster(t.db)).toBe(1)
    expect(await row(p.id)).toMatchObject({ email: p.email, display_name: 'Back Again', removed: false })
    expect(await teammateCount()).toBe(1)
  })

  it('is restored by the canonical address when the GitHub identity path resolves an alias', async () => {
    const p = await removed({ email: 'canonical@gone.test' })
    const id = await resolveTeammateId(t.db, 'alias@gone.test', async () => 'canonical@gone.test')
    expect(id).toBe(p.id)
    expect((await row(p.id)).email).toBe('canonical@gone.test')
  })

  it('is not matched after the key is rotated, so a new row is the result', async () => {
    const p = await removed()
    const original = process.env.NUXT_HMAC_SESSION_KEY
    try {
      useKey(randomBytes(48).toString('base64'))
      expect(await restoreRemovedByEmail(t.db, { email: p.email })).toBeNull()
    } finally {
      useKey(original)
    }
  })
})

describe('every column that references a teammate is either checked or on the ignore list', () => {
  const IGNORED_TABLES = new Set<string>([
    'actual_spend', 'attribution_record', 'audit_event', 'm365_balance_cache',
    'client_connection_setting', 'copilot_rate_plan', 'department_to_region', 'directory_exclusion_pattern',
    'finance_period', 'governance_cutover_state', 'governance_setting', 'm365_people_setting', 'm365_price',
    'm365_tenant', 'mail_settings', 'org_setup_dismissal', 'placement_check_cycle', 'preview_feature_setting',
    'project_lifecycle_policy', 'rate_card', 'reconciliation_backfill_request', 'report_visibility_setting',
    'reporting_line_setting', 'sync_conflict', 'system_client', 'telemetry_recovery_request',
    'topup_warning_setting', 'usage_assignment_share', 'worker_enablement', 'usage_unit_placement', 'placement_evidence',
    'directory_region_rule', 'reporting_snapshot', 'tagging_guidance', 'agent', 'agent_project_link',
    'project_budget_end_ack', 'financial_year_setting',
    // why(invariant): FinOps savings rows are a nightly snapshot derived from usage and cascade with the teammate, so they never hold a removal back.
    'finops_lever_day',
    // why(invariant): campaign owners, archivers and note authors are FinOps staff named the way the audit log names them, so the reference never holds a removal back.
    'finops_campaign', 'finops_annotation',
    // why(invariant): an import's record holds counters and ids only, like the ledger rows it wrote, so it never holds a removal back.
    'instance_usage_import',
    // why(invariant): feedback and its messages are deleted with the person, so they never hold a removal back; the setting names the admin who changed it.
    'feedback', 'feedback_message', 'feedback_setting',
  ])

  it('lists no foreign key to teammate that the eligibility check neither reads nor ignores', async () => {
    const fks = await t.client<{ t: string; c: string }[]>`
      SELECT cl.relname AS t, a.attname AS c
        FROM pg_constraint k
        JOIN pg_class cl ON cl.oid = k.conrelid
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
       WHERE k.contype = 'f' AND k.conparentid = 0 AND k.confrelid = 'teammate'::regclass`
    const sqlText = removalConditions(removalWindow(13)).map((c) => new PgDialect().sqlToQuery(c.keeps).sql).join('\n')
    const unchecked = fks.filter((f) => !IGNORED_TABLES.has(f.t) && !sqlText.includes(f.t))
    expect(unchecked.map((f) => `${f.t}.${f.c}`)).toEqual([])
  })
})

describe('personal field removal beside other writers', () => {
  it('waits for a roster refresh holding the roster lock, then keeps a person that refresh lists', async () => {
    const p = await person()
    const roster = await t.client.reserve()
    let settled = false
    try {
      await roster`BEGIN`
      await roster`SELECT pg_advisory_xact_lock(hashtext(${ROSTER_LOCK}))`
      await roster`INSERT INTO directory_roster (oid, mail, upn, display_name) VALUES (${p.oid}, ${p.email}, ${p.email}, 'Gone Person')`
      const removal = run().then((r) => {
        settled = true
        return r
      })
      await new Promise((r) => setTimeout(r, 1_500))
      expect(settled, 'removal ran while the roster refresh held its lock').toBe(false)
      await roster`COMMIT`
      expect((await removal).removed).toBe(0)
      expect((await row(p.id)).removed).toBe(false)
    } finally {
      await roster`ROLLBACK`.catch(() => undefined)
      roster.release()
    }
  })

  it('a directory snapshot written after removal does not put the directory fields back', async () => {
    const p = await person()
    expect((await run()).removed).toBe(1)
    await captureDirectorySnapshot(t.db, p.id, { department: 'Back', companyName: 'Again' })
    const r = await row(p.id)
    expect(r.removed).toBe(true)
    expect(r.metadata).toEqual({ keep: 1 })
  })
})
