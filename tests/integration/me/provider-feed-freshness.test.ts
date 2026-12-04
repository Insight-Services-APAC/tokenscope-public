// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { getMyProviderFeedFreshness } from '../../../server/utils/me-queries'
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

async function claudeDay(daysAgo: number, writtenDaysAgo: number): Promise<void> {
  await t.client.unsafe(`
    INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, pulled_at)
    VALUES ('${teammateId}'::uuid, (now() AT TIME ZONE 'UTC')::date - ${daysAgo}, 'claude-code', 1, 1, 1,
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

const minutes = () => getMyProviderFeedFreshness(t.db as never, teammateId)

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
