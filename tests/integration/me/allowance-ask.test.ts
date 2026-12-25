// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import type { AllowanceAsk } from '../../../shared/usage/allowance-ask'
import * as schema from '../../../drizzle/schema'
import { evaluateBaseAllowance } from '../../../server/alerts/base-allowance'
import { placeStretchOnRows } from '../../../server/work/place'
import { tagSessionTx } from '../../../server/utils/tag-session'
import usageGet from '../../../server/api/v1/me/usage.get'
import homeGet from '../../../server/api/v1/me/home.get'

let t: TestDb
const region: Record<string, string> = {}
const unit: Record<string, string> = {}
const proj: Record<string, string> = {}
const saved = { offer: process.env.NUXT_PREVIEW_FEATURES, allowance: process.env.NUXT_BASE_ALLOWANCE_USD }

const TODAY = new Date().toISOString().slice(0, 10)
const FIRST = `${TODAY.slice(0, 8)}01`
const MONTH = TODAY.slice(0, 7)
const RULE = '9a1e0000-0000-4000-8000-000000124299'

const PEOPLE = [
  'oneTool', 'assignedTool', 'ownRule', 'endedRule', 'partRule', 'noPrice', 'exact', 'cent', 'provider',
  'answers', 'offMember', 'offNobody', 'chatOnly', 'farBig', 'nearSmall', 'zero', 'boss',
  'detected', 'setWork', 'cliSession', 'onProject', 'folder', 'lateLabel',
] as const
type Key = (typeof PEOPLE)[number]
const id = (key: Key) => `9a1e0000-0000-4000-8000-0000001242${String(PEOPLE.indexOf(key) + 10)}`
const homeOf = (key: Key) => (key === 'farBig' ? 'far' : 'near')

const session = (key: Key): Session =>
  ({
    teammateId: id(key),
    email: `${key}@ask.test`,
    displayName: key,
    role: 'developer',
    regionId: region[homeOf(key)],
    orgPath: homeOf(key),
    issuedAt: new Date().toISOString(),
  }) as Session

// why(invariant): one unaccounted row a tool and day, as the reconciliation writes them.
async function spend(key: Key, tool: string, usd: string, day = TODAY): Promise<void> {
  const r = homeOf(key)
  await t.client`
    INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${id(key)}::uuid, ${region[r]!}::uuid, ${unit[r]!}::uuid, ${day}::date, ${tool}, ${usd}::numeric, 1000, 'api-reconciled')`
}

type Label = { activity: string | null; workSource: 'detection' | null }

// why(invariant): a page reads up to its own now and not that millisecond, so usage stamped in it would be seen by the next page only.
const aMomentAgo = () => new Date(Date.now() - 1000)

// why(invariant): one priced session in the ledger, as the joiner writes it: a folder's default activity has no work source.
async function ledgerSession(key: Key, tool: string, usd: string, sid: string = randomUUID(), label: Label = { activity: null, workSource: null }): Promise<string> {
  const r = homeOf(key)
  const instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId, principalOid: `oid-${instanceId}`, teammateId: id(key), projectCodeHash: `h-${instanceId.slice(0, 8)}`, rawProjectCode: 'X',
    tool, sessionTokenHash: `tok-${instanceId}`, tsStart: new Date(), regionId: region[r]!, orgUnitId: unit[r]!, costOwningUnitId: unit[r]!,
  })
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: sid, teammateId: id(key), projectId: null, regionId: region[r]!, orgUnitId: unit[r]!, costOwningUnitId: unit[r]!, tool,
    model: 'claude-opus-4-1', tokenType: 'output', tokens: 1000n, costUsd: usd, rateCardId: rc!.id, rateCardVersion: rc!.version,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: aMomentAgo(), ...label,
  })
  return sid
}

const addStretch = (key: Key, sid: string, source: 'person' | 'detection', activity: string, from: Date) =>
  t.client`
    INSERT INTO work_stretch (teammate_id, claude_session_id, activity, source, ts_from, created_at)
    VALUES (${id(key)}::uuid, ${sid}, ${activity}, ${source}, ${from.toISOString()}::timestamptz, clock_timestamp())`

// why(invariant): a stretch that begins now, after the rows already there, so it labels none of them.
const inferredStretch = (key: Key, sid: string, activity: string) => addStretch(key, sid, 'detection', activity, new Date())

async function stretch(key: Key, sid: string, source: 'person' | 'detection', activity: string): Promise<void> {
  const from = new Date(Date.now() - 3_600_000)
  await addStretch(key, sid, source, activity, from)
  await placeStretchOnRows(t.db, id(key), sid, from, { activity, useCase: null, workItem: null, workSource: source })
}

async function rule(key: Key, tool: string, project: string, pct = 100): Promise<void> {
  await t.client`
    INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
    VALUES (${id(key)}::uuid, ${tool}, daterange(${TODAY}::date, NULL), 'own-default', ${RULE}::uuid,
            ${JSON.stringify([{ p: proj[project]!, pct, src: RULE, b: 'own-default' }])}::text::jsonb)`
}

const conditions = (key: Key) =>
  t.client<{ open: boolean; facts: Record<string, unknown> }[]>`
    SELECT (cleared_at IS NULL) AS open, facts::jsonb AS facts
      FROM alert_condition WHERE kind = 'base-allowance' AND teammate_id = ${id(key)}::uuid ORDER BY opened_at`

// why(invariant): the three places read one answer, so every case checks all three.
async function everywhere(key: Key): Promise<AllowanceAsk> {
  const home = (await homeGet(routeEvent({ method: 'GET', session: session(key) }))) as { allowance_ask: AllowanceAsk }
  const usage = (await usageGet(routeEvent({ method: 'GET', session: session(key) }))) as { allowance_ask: AllowanceAsk }
  expect(usage.allowance_ask).toEqual(home.allowance_ask)
  const run = await evaluateBaseAllowance(t.db, new Date())
  expect(run.failed).toBe(0)
  const open = (await conditions(key)).filter((c) => c.open)
  expect(open).toHaveLength(home.allowance_ask.asked ? 1 : 0)
  if (home.allowance_ask.asked) {
    expect(open[0]!.facts).toMatchObject({
      month: home.allowance_ask.month,
      openUsd: Number(home.allowance_ask.open_usd),
      unallocatedUsd: Number(home.allowance_ask.total_usd),
      allowanceUsd: Number(home.allowance_ask.allowance_usd),
    })
    expect((open[0]!.facts.steps as string[])[0]).toBe(home.allowance_ask.steps[0])
  }
  return home.allowance_ask
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'allowance-ask-test-padded-to-thirty-two-chars!'
  process.env.NUXT_HMAC_SESSION_KEY = 'allowance-ask-test-hmac-key-padded-well-beyond-32-chars'
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  process.env.NUXT_BASE_ALLOWANCE_USD = '100'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  await t.client`UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.detection_source' AND scope_type = 'platform'`
  await t.client`UPDATE governance_setting SET value_numeric = 0 WHERE key = 'work.detection_on_from'`

  for (const r of ['near', 'far']) {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES (${'ask-' + r}, ${r}) RETURNING id::text AS id`
    region[r] = row!.id
    const [u] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${row!.id}::uuid, ${r}::ltree, ${'ask-' + r}, ${r}, 'bu', true) RETURNING id::text AS id`
    unit[r] = u!.id
  }
  for (const key of PEOPLE) {
    const r = homeOf(key)
    await t.client`
      INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
      VALUES (${id(key)}::uuid, ${'oid-ask-' + key}, ${key + '@ask.test'}, ${key}, 'developer',
              ${region[r]!}::uuid, ${unit[r]!}::uuid, true, now())`
  }
  for (const [code, end] of [['LIVE', null], ['ENDED', '2 days']] as const) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
      VALUES (${'ASK-' + code}, ${'h-ask-' + code}, ${code}, 'internal', ${region.near!}::uuid, ${unit.near!}::uuid,
              now() - ${end}::interval)
      RETURNING id::text AS id`
    proj[code] = p!.id
  }
  for (const key of ['offMember', 'cliSession', 'onProject', 'chatOnly'] as const) {
    await t.client`
      INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${proj.LIVE!}::uuid, ${id(key)}::uuid, tstzrange(now() - interval '60 days', NULL), 'member')`
  }
}, 180_000)

afterAll(async () => {
  if (saved.offer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = saved.offer
  if (saved.allowance === undefined) delete process.env.NUXT_BASE_ALLOWANCE_USD
  else process.env.NUXT_BASE_ALLOWANCE_USD = saved.allowance
  await stopTestDb(t)
}, 30_000)

describe('what a rule covers', () => {
  it('a default for one tool leaves only the other tool open, the days before it included', async () => {
    await spend('oneTool', 'claude-code', '300', FIRST)
    await spend('oneTool', 'codex', '40')
    expect(await everywhere('oneTool')).toMatchObject({ asked: true, open_usd: '340.00', total_usd: '340.00' })
    await rule('oneTool', 'claude-code', 'LIVE')
    expect(await everywhere('oneTool')).toMatchObject({
      month: MONTH, allowance_usd: '100.00', open_usd: '40.00', asked: false, tools: [{ tool: 'codex', open_usd: '40.00' }], steps: [],
    })
  })

  it('an assignment for one tool, through the real resolver', async () => {
    await spend('assignedTool', 'copilot-cli', '300', FIRST)
    await spend('assignedTool', 'claude-code', '150')
    await t.client.begin(async (tx) => {
      const [a] = await tx<{ id: string }[]>`
        INSERT INTO usage_assignment (status, created_by, from_day, to_day, tools)
        VALUES ('active', ${id('boss')}::uuid, ${TODAY}::date, NULL, ARRAY['copilot-cli']::text[])
        RETURNING id::text AS id`
      await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj.LIVE!}::uuid, 100)`
      await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${id('assignedTool')}::uuid)`
      await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
      await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
      await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
    })
    expect(await everywhere('assignedTool')).toMatchObject({
      asked: true, open_usd: '150.00', tools: [{ tool: 'claude', open_usd: '150.00' }],
      steps: ['ask-assignment', 'ask-to-be-added', 'tag-items'],
    })
  })

  it("a tool's own rule wins over the one for every tool, even when its project has ended", async () => {
    await rule('ownRule', '*', 'LIVE')
    await rule('ownRule', 'codex', 'ENDED')
    await spend('ownRule', 'claude-code', '500')
    await spend('ownRule', 'codex', '120')
    expect(await everywhere('ownRule')).toMatchObject({ asked: true, open_usd: '120.00', tools: [{ tool: 'codex', open_usd: '120.00' }] })
  })

  it('a rule whose project has ended covers nothing', async () => {
    await rule('endedRule', '*', 'ENDED')
    await spend('endedRule', 'claude-code', '150')
    expect(await everywhere('endedRule')).toMatchObject({ asked: true, open_usd: '150.00' })
  })

  it('a rule for part of the usage covers the tool; the rest stays in the total', async () => {
    await rule('partRule', '*', 'LIVE', 50)
    await spend('partRule', 'claude-code', '400')
    expect(await everywhere('partRule')).toMatchObject({ asked: false, open_usd: '0.00', total_usd: '200.00' })
  })

  it('money with no session behind it is open until a rule covers its tool', async () => {
    await t.client`
      INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${id('provider')}::uuid, ${TODAY}::date, 'claude-ai', 1000, 1000, 130, 'anthropic-analytics-api', false)`
    expect(await everywhere('provider')).toMatchObject({
      asked: true, open_usd: '130.00', tools: [{ tool: 'claude', open_usd: '130.00' }], steps: ['ask-assignment', 'ask-to-be-added'],
    })
    const [item] = (await conditions('provider')).filter((c) => c.open)
    expect(String(item!.facts.line)).not.toContain('worklist')
    await rule('provider', '*', 'LIVE')
    expect(await everywhere('provider')).toMatchObject({ asked: false, open_usd: '0.00' })
  })
})

describe('whose answer an activity is', () => {
  it("detection's activity leaves the money open, with nothing to tag, until the person tags the session", async () => {
    const sid = await ledgerSession('detected', 'claude-code', '150')
    expect((await everywhere('detected')).steps).toContain('tag-items')
    await stretch('detected', sid, 'detection', 'Build')
    expect(await everywhere('detected')).toMatchObject({ asked: true, open_usd: '150.00', steps: ['ask-assignment', 'ask-to-be-added'] })
    const home = (await homeGet(routeEvent({ method: 'GET', session: session('detected') }))) as {
      unallocated: { tagged_cost_usd: string; untagged_cost_usd: string; needs_tagging_count: number }
    }
    const usage = (await usageGet(routeEvent({ method: 'GET', session: session('detected') }))) as { mix: { tagged_spend: { activity: string; cost_usd: string; sessions: number }[] } }
    expect(home.unallocated).toMatchObject({ tagged_cost_usd: '150.00', untagged_cost_usd: '0.00', needs_tagging_count: 0 })
    expect(usage.mix.tagged_spend).toMatchObject([{ activity: 'Build', cost_usd: '150.00', sessions: 1 }])

    await t.db.transaction((tx) =>
      tagSessionTx(tx as never, id('detected'), sid, { setProject: false, projectVal: null, setActivity: true, activityVal: 'Research' }, { actorSystem: 'test' }))
    expect(await everywhere('detected')).toMatchObject({ asked: false, open_usd: '0.00', total_usd: '150.00' })
  })

  it("the folder's default activity is an answer, also when detection labels the rest of the session", async () => {
    const sid = await ledgerSession('folder', 'claude-code', '100', undefined, { activity: 'Research', workSource: null })
    expect(await everywhere('folder')).toMatchObject({ asked: false, open_usd: '0.00', total_usd: '100.00' })
    await inferredStretch('folder', sid, 'Build')
    await ledgerSession('folder', 'claude-code', '50', sid, { activity: 'Build', workSource: 'detection' })
    expect(await everywhere('folder')).toMatchObject({ asked: false, open_usd: '0.00', total_usd: '150.00' })
  })

  it('a session with no activity until detection gave it one stays open', async () => {
    const sid = await ledgerSession('lateLabel', 'claude-code', '100')
    await inferredStretch('lateLabel', sid, 'Build')
    await ledgerSession('lateLabel', 'claude-code', '50', sid, { activity: 'Build', workSource: 'detection' })
    expect(await everywhere('lateLabel')).toMatchObject({ asked: true, open_usd: '150.00', total_usd: '150.00' })
  })

  it("the person's own set_work is an answer, also over an earlier detection", async () => {
    const sid = await ledgerSession('setWork', 'claude-code', '150')
    await stretch('setWork', sid, 'detection', 'Build')
    expect((await everywhere('setWork')).asked).toBe(true)
    await stretch('setWork', sid, 'person', 'Research')
    expect(await everywhere('setWork')).toMatchObject({ asked: false, open_usd: '0.00', total_usd: '150.00' })
  })
})

describe('a person on a project, with the preview on', () => {
  it('is told about a default project and their repos', async () => {
    await spend('onProject', 'claude-code', '150')
    expect((await everywhere('onProject')).steps).toEqual(['default-project', 'ask-assignment', 'bind-repo', 'tag-items'])
  })
})

describe('the threshold', () => {
  it('exactly the allowance is not asked, one cent over is', async () => {
    await spend('exact', 'claude-code', '60')
    await spend('exact', 'codex', '40')
    expect(await everywhere('exact')).toMatchObject({ asked: false, open_usd: '100.00', steps: [] })
    await spend('cent', 'claude-code', '60')
    await spend('cent', 'codex', '40.01')
    expect(await everywhere('cent')).toMatchObject({ asked: true, open_usd: '100.01' })
  })

  it('usage with no price adds nothing', async () => {
    await spend('noPrice', 'codex', '0')
    expect(await everywhere('noPrice')).toMatchObject({ asked: false, open_usd: '0.00', tools: [] })
  })

  it('an allowance of 0 never asks', async () => {
    await spend('zero', 'claude-code', '900')
    process.env.NUXT_BASE_ALLOWANCE_USD = '0'
    try {
      expect(await everywhere('zero')).toMatchObject({ allowance_usd: '0.00', asked: false, open_usd: '900.00' })
    } finally {
      process.env.NUXT_BASE_ALLOWANCE_USD = '100'
    }
  })

  it('everything answered clears the item; a small new item stays quiet, a large one asks again', async () => {
    await spend('answers', 'claude-code', '180')
    expect((await everywhere('answers')).asked).toBe(true)
    await t.client`UPDATE unaccounted_usage SET dismissed_at = now() WHERE teammate_id = ${id('answers')}::uuid`
    expect(await everywhere('answers')).toMatchObject({ asked: false, open_usd: '0.00', total_usd: '180.00' })
    await spend('answers', 'codex', '5')
    expect(await everywhere('answers')).toMatchObject({ asked: false, open_usd: '5.00', total_usd: '185.00' })
    await spend('answers', 'copilot-cli', '120')
    expect(await everywhere('answers')).toMatchObject({ asked: true, open_usd: '125.00', total_usd: '305.00' })
    await t.client`UPDATE unaccounted_usage SET activity = 'Research' WHERE teammate_id = ${id('answers')}::uuid AND tool = 'copilot-cli'`
    expect(await everywhere('answers')).toMatchObject({ asked: false, open_usd: '5.00' })
  })
})

describe('with the AI budget preview off', () => {
  beforeAll(async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
  })
  afterAll(async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
  })
  afterEach(async () => {
    await t.client`DELETE FROM governance_setting WHERE key = 'work.detection_source' AND scope_type = 'region'`
  })

  it('on a project: a default Copilot project first, and it covers the Copilot days once set', async () => {
    await spend('offMember', 'copilot-cli', '150', FIRST)
    await spend('offMember', 'claude-code', '30')
    expect((await everywhere('offMember')).steps).toEqual(['copilot-default', 'bind-repo', 'tag-items'])
    await t.client`
      INSERT INTO copilot_default_project (teammate_id, project_id, set_at)
      VALUES (${id('offMember')}::uuid, ${proj.LIVE!}::uuid, now())`
    expect(await everywhere('offMember')).toMatchObject({ asked: false, open_usd: '30.00', tools: [{ tool: 'claude', open_usd: '30.00' }] })

    await t.client`
      INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric)
      VALUES ('work.detection_source', 'region', ${region.near!}::uuid, 0)`
    expect(await everywhere('offMember')).toMatchObject({ asked: true, open_usd: '180.00', steps: ['bind-repo', 'tag-items'] })
  })

  it('a Copilot session is not a day a default Copilot project places: it is neither offered for it nor covered by it', async () => {
    await ledgerSession('cliSession', 'copilot-cli', '150')
    const before = await everywhere('cliSession')
    expect(before).toMatchObject({ asked: true, open_usd: '150.00', steps: ['bind-repo', 'tag-items'] })
    await t.client`
      INSERT INTO copilot_default_project (teammate_id, project_id, set_at)
      VALUES (${id('cliSession')}::uuid, ${proj.LIVE!}::uuid, now())`
    expect(await everywhere('cliSession')).toEqual(before)
  })

  it('is not asked when nothing they can do would help, and is asked once the preview gives a step that does', async () => {
    await t.client`
      INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${id('chatOnly')}::uuid, ${TODAY}::date, 'claude-ai', 1000, 1000, 130, 'anthropic-analytics-api', false)`
    expect(await everywhere('chatOnly')).toMatchObject({ asked: false, steps: [], open_usd: '130.00', total_usd: '130.00' })
    await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    const on = await everywhere('chatOnly')
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    expect(on).toMatchObject({ asked: true, steps: ['default-project', 'ask-assignment'], total_usd: '130.00' })
  })

  it('on no project: ask to be added, and no step that belongs to the preview', async () => {
    await spend('offNobody', 'copilot-cli', '150')
    expect((await everywhere('offNobody')).steps).toEqual(['ask-to-be-added', 'tag-items'])
  })
})

describe('whose spend it is', () => {
  it("a person of a second region is answered from their own spend, and nobody else's reaches the first", async () => {
    await spend('farBig', 'claude-code', '700')
    await spend('nearSmall', 'claude-code', '7')
    expect(await everywhere('farBig')).toMatchObject({ asked: true, open_usd: '700.00', total_usd: '700.00' })
    expect(await everywhere('nearSmall')).toMatchObject({ asked: false, open_usd: '7.00', total_usd: '7.00' })
  })
})
