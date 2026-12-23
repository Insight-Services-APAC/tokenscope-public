// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { getMyProviderFeedFreshness, getMyProviderMonth } from '../../../server/usage/spend'
import {
  ACTUAL_SPEND_PULL_REACH_DAYS,
  GITHUB_USAGE_PULL_REACH_DAYS,
  githubUsageSource,
  recordSourceObserved,
} from '../../../server/usage/source-observation'
import { ANTHROPIC_REVISION_WINDOW_DAYS } from '../../../server/workers/registry'

let t: TestDb
let teammateId = ''

const SOURCE = 'anthropic-analytics-api:feed-test'
const DAY_MINUTES = 24 * 60

async function claudeDay(daysAgo: number, writtenDaysAgo: number, tool = 'claude-code'): Promise<void> {
  await t.client.unsafe(`
    INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, pulled_at)
    VALUES ('${teammateId}'::uuid, (now() AT TIME ZONE 'UTC')::date - ${daysAgo}, '${tool}', 1, 1, 1,
            '${SOURCE}', now() - interval '${writtenDaysAgo} days')`)
}

async function githubDay(daysAgo: number, writtenDaysAgo: number): Promise<void> {
  await t.client.unsafe(`
    INSERT INTO reconciliation_record
      (teammate_id, provider, enterprise_ref, period_date, category, scope,
       actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, computed_at)
    VALUES ('${teammateId}'::uuid, 'github', 'feed-ent', (now() AT TIME ZONE 'UTC')::date - ${daysAgo},
            'copilot_interactive', 'teammate', 1, 0, 1, 'indicative', 'untagged',
            now() - interval '${writtenDaysAgo} days')`)
}

const minutes = async () => (await getMyProviderFeedFreshness(t.db as never, teammateId)).minutes
// why(invariant): both pages must name the same late provider, so each case reads My usage's and Home's.
async function late() {
  const now = new Date()
  const onUsage = await getMyProviderFeedFreshness(t.db as never, teammateId, now)
  const onHome = await getMyProviderMonth(t.db as never, teammateId, now)
  expect(onHome.lateFeeds).toEqual(onUsage.lateFeeds)
  expect(onHome.githubLastDay).toBe(onUsage.githubLastDay)
  return onUsage.lateFeeds
}
async function pulled(source: string, daysAgo: number): Promise<void> {
  await recordSourceObserved(t.db, 'pull', source)
  await t.client`UPDATE provider_source_observation SET observed_at = now() - make_interval(days => ${daysAgo}, mins => 5) WHERE source = ${source} AND kind = 'pull'`
}
const connect = async (mode: 'reconciled' | 'indicative') => {
  await t.client`UPDATE provider_org SET reconciliation_mode = ${mode} WHERE external_org_id = 'feed-test'`
  await t.client`UPDATE provider_enterprise SET reconciliation_mode = ${mode} WHERE external_id = 'feed-ent'`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'pff', displayName: 'PFF' }).returning()
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: r!.id, path: 'pff.bu', code: 'pff-bu', displayName: 'PFF BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-pff', email: 'pff@example.com', regionId: r!.id, orgUnitId: ou!.id })
    .returning()
  teammateId = tm!.id
  await t.db.insert(schema.providerOrg).values({ provider: 'anthropic', externalOrgId: 'feed-test', displayName: 'Feed org', reconciliationMode: 'reconciled' })
  await t.db.insert(schema.providerEnterprise).values({ provider: 'github', externalId: 'feed-ent', displayName: 'Feed enterprise', reconciliationMode: 'reconciled' })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM provider_source_observation`
})

describe('getMyProviderFeedFreshness', () => {
  it('no feed has landed anything: null', async () => {
    expect(await minutes()).toBeNull()
  })

  it('with no record of a pull, a row is as fresh as its own last write (as before)', async () => {
    await claudeDay(1, 3)
    const m = await minutes()
    expect(m).toBeGreaterThanOrEqual(3 * DAY_MINUTES - 5)
    expect(m).toBeLessThan(3 * DAY_MINUTES + 5)
  })

  it('someone idle for three days is NOT three days stale: their source was pulled a moment ago', async () => {
    await claudeDay(3, 3)
    await recordSourceObserved(t.db, 'pull', SOURCE)
    expect(await minutes()).toBeLessThan(5)
  })

  it('a pull of ANOTHER source says nothing about this person\'s feed', async () => {
    await claudeDay(3, 3)
    await recordSourceObserved(t.db, 'pull', 'anthropic-analytics-api:someone-else')
    expect(await minutes()).toBeGreaterThanOrEqual(3 * DAY_MINUTES - 5)
  })

  it('a transform is not a pull: the two clocks do not stand in for each other', async () => {
    await claudeDay(3, 3)
    await recordSourceObserved(t.db, 'transform', SOURCE)
    expect(await minutes()).toBeGreaterThanOrEqual(3 * DAY_MINUTES - 5)
  })

  it('a row older than a pull reaches keeps its own instant: the pull never re-asserted it', async () => {
    const beyond = ACTUAL_SPEND_PULL_REACH_DAYS + 9
    await claudeDay(beyond, beyond)
    await recordSourceObserved(t.db, 'pull', SOURCE)
    expect(await minutes()).toBeGreaterThanOrEqual(beyond * DAY_MINUTES - 5)
  })

  it('GitHub: yesterday\'s record takes the sync\'s time; an older one does not', async () => {
    await githubDay(GITHUB_USAGE_PULL_REACH_DAYS, 2)
    expect(await minutes()).toBeGreaterThanOrEqual(2 * DAY_MINUTES - 5)
    await recordSourceObserved(t.db, 'pull', githubUsageSource('feed-ent'))
    expect(await minutes()).toBeLessThan(5)

    await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
    await githubDay(GITHUB_USAGE_PULL_REACH_DAYS + 4, 5)
    expect(await minutes()).toBeGreaterThanOrEqual(5 * DAY_MINUTES - 5)
  })

  it('the STALEST feed still decides: a fresh Claude pull does not hide a GitHub sync that stopped', async () => {
    await claudeDay(1, 1)
    await recordSourceObserved(t.db, 'pull', SOURCE)
    await githubDay(1, 2)
    expect(await minutes()).toBeGreaterThanOrEqual(2 * DAY_MINUTES - 5)
  })

  it('the reach covers the Claude poller\'s re-pull window and the seat row dated the first of the month', () => {
    expect(ACTUAL_SPEND_PULL_REACH_DAYS).toBeGreaterThanOrEqual(ANTHROPIC_REVISION_WINDOW_DAYS)
    expect(ACTUAL_SPEND_PULL_REACH_DAYS).toBeGreaterThanOrEqual(31)
  })
})

describe('the last day GitHub reported for the person', () => {
  it('is their newest GitHub day on both pages, and none without one', async () => {
    await claudeDay(1, 1)
    await late()
    expect((await getMyProviderMonth(t.db as never, teammateId, new Date())).githubLastDay).toBeNull()
    await githubDay(9, 9)
    await githubDay(4, 4)
    await late()
    const [d] = await t.client<{ day: string }[]>`SELECT ((now() AT TIME ZONE 'UTC')::date - 4)::text AS day`
    expect((await getMyProviderMonth(t.db as never, teammateId, new Date())).githubLastDay).toBe(d!.day)
  })
})

describe('the late feeds the two pages name', () => {
  const GITHUB = githubUsageSource('feed-ent')
  beforeEach(() => connect('reconciled'))

  it('someone who has not used Copilot for days is not told it is late: its source was pulled a moment ago', async () => {
    await githubDay(9, 9)
    await pulled(GITHUB, 0)
    expect(await late()).toEqual([])
  })

  it('a GitHub pull that stopped two days ago names GitHub Copilot, two days', async () => {
    await githubDay(3, 3)
    await pulled(GITHUB, 2)
    expect(await late()).toEqual([{ name: 'GitHub Copilot', days: 2, since: expect.any(String) }])
  })

  it('Claude Code alone never makes Claude late: its money comes from the device', async () => {
    await claudeDay(3, 3)
    await pulled(SOURCE, 3)
    expect(await late()).toEqual([])
  })

  it('Claude usage only Anthropic reports makes some of Claude late, and the latest provider comes first', async () => {
    await claudeDay(3, 3, 'claude-ai')
    await pulled(SOURCE, 4)
    await githubDay(3, 3)
    await pulled(GITHUB, 2)
    expect(await late()).toEqual([{ name: 'Claude', part: true, days: 4, since: expect.any(String) }, { name: 'GitHub Copilot', days: 2, since: expect.any(String) }])
  })

  it('a feed down for weeks is still named to someone who used it before it stopped, and never to someone long gone by then', async () => {
    await githubDay(41, 41)
    await pulled(GITHUB, 40)
    expect(await late()).toEqual([{ name: 'GitHub Copilot', days: 40, since: expect.any(String) }])
    await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
    await githubDay(40 + ACTUAL_SPEND_PULL_REACH_DAYS + 2, 41)
    expect(await late()).toEqual([])
  })

  it('names nothing when no pull was ever recorded, the source is no longer connected, or the last use is long past', async () => {
    await githubDay(3, 3)
    expect(await late()).toEqual([])
    await pulled(GITHUB, 2)
    await connect('indicative')
    expect(await late()).toEqual([])
    await connect('reconciled')
    expect(await late()).toHaveLength(1)
    await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
    await githubDay(ACTUAL_SPEND_PULL_REACH_DAYS + 4, 3)
    expect(await late()).toEqual([])
  })
})
