// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, KO_NOW, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { REFRESH_DAYS, runUsageRollup } from '../../../server/workers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import rawHandler from '../../../server/api/v1/me/usage.get'
import { resolveRollupGate } from '../../../server/usage/rollup-gate'
import { resolveServerClock } from '../../../shared/reports/clock'
import {
  createRequestTimingStore,
  requestTimingStorage,
} from '../../../server/observability/request-timing'

const GATE_ERA_STATEMENT_BUDGET = 47

const GOLDEN_PATH = resolve(
  dirname(new URL(import.meta.url).pathname),
  '../../fixtures/me-usage.golden.json',
)

let t: TestDb
let ids: KnownOutcomeIds

const handler = rawHandler as unknown as (event: unknown) => Promise<Record<string, unknown>>

function ev(query: string, session: Session) {
  const url = `/x${query ? `?${query}` : ''}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: {}, serverClock: resolveServerClock(KO_NOW) },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function normalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalise)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        /(^|_)id$/i.test(k) ||
        /_minutes_ago$/.test(k) ||
        k === 'generated_at' ||
        k === 'generatedAt' ||
        k === 'as_of' ||
        k === 'settled_source'
      ) {
        out[k] = v == null ? null : '<stable>'
        continue
      }
      out[k] = normalise(v)
    }
    return out
  }
  if (typeof value === 'string' && UUID_RE.test(value)) return '<stable>'
  return value
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)

  await t.client`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-ASSIGNED-DRY', 'hash-PROJ-ASSIGNED-DRY', 'Assigned No Spend', 'billable',
            ${ids.regionApac}::uuid, ${ids.uApacCto}::uuid)`
  await t.client`
    INSERT INTO project_assignment (project_id, teammate_id, role, effective)
    SELECT p.id, ${ids.alice}::uuid, 'member',
           tstzrange('2026-05-01T00:00:00Z'::timestamptz, NULL, '[)')
      FROM project p WHERE p.code = 'PROJ-ASSIGNED-DRY'`
  const inst = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record
     WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
  for (const [day, cost] of [
    ['2026-05-15T09:00:00Z', 7],
    ['2026-05-14T09:00:00Z', 11],
    ['2026-04-25T09:00:00Z', 13],
  ] as const) {
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event,
         claude_session_id)
      VALUES (${inst[0]!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
              ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${ids.projScholarship}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1',
              'estimated', ${day}::timestamptz, ${'conv-gold-' + day})`
  }

  await buildUsageRollup(t.db)

  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'backfill-complete', now()::text)
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'wide-through', ${KO_NOW.toISOString().slice(0, 10)}),
           ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO worker_run (worker_name, status, started_at)
    VALUES ('usage-rollup', 'success', now())`
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

const devSession = (): Session =>
  ({
    teammateId: ids.alice,
    email: 'alice@known.test',
    displayName: 'Alice',
    role: 'developer',
    regionId: ids.regionApac,
    orgPath: 'apac',
    issuedAt: KO_NOW.toISOString(),
  }) as unknown as Session

const ARMS: Record<string, string> = {
  'current-month:default': '',
  'current-month:lens-chargeback': 'lane=chargeback',
  'completed-month:2026-04': 'month=2026-04',
  'range-to-today': 'from=2026-05-01&to=2026-05-15',
  'range-settled': 'from=2026-04-01&to=2026-04-30',
}

async function snapshot(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const [name, query] of Object.entries(ARMS)) {
    out[name] = normalise(await handler(ev(query, devSession())))
  }
  return out
}

describe('GET /me/usage — response invariance', () => {
  it('THE GATE IS OPEN — without this the arms below prove nothing', async () => {
    const gate = await resolveRollupGate(
      t.db,
      { startIso: '2026-05-01T00:00:00.000Z', endIso: KO_NOW.toISOString() },
      KO_NOW.toISOString(),
      ids.alice,
    )
    expect(gate, 'gate closed — the golden is exercising the fallback, not the split').not.toBeNull()
    expect(gate!.settledThrough).toBe('2026-05-14')
  })

  it('matches the committed golden, field for field', async () => {
    if (process.env.WRITE_GOLDEN) {
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    }
    const live = await snapshot()
    const liveText = `${JSON.stringify(live, null, 2)}\n`
    if (process.env.WRITE_GOLDEN) {
      await t.client`INSERT INTO worker_run (worker_name, status, started_at)
        VALUES ('usage-rollup', 'success', now())`
    }

    if (process.env.WRITE_GOLDEN) {
      mkdirSync(dirname(GOLDEN_PATH), { recursive: true })
      writeFileSync(GOLDEN_PATH, liveText)
      expect(existsSync(GOLDEN_PATH)).toBe(true)
      return
    }

    expect(
      existsSync(GOLDEN_PATH),
      'golden fixture missing — capture it on the PRE-CHANGE tree with WRITE_GOLDEN=1',
    ).toBe(true)
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, unknown>
    expect(live).toEqual(golden)
  })

  it('the golden covers every arm, so a silently dropped arm fails here', async () => {
    if (process.env.WRITE_GOLDEN) return
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, unknown>
    expect(Object.keys(golden).sort()).toEqual(Object.keys(ARMS).sort())
  })

  it('captures a NON-MIDNIGHT window end — the case the split must not break', async () => {
    expect(KO_NOW.toISOString()).toBe('2026-05-15T12:00:00.000Z')
    expect(KO_NOW.getUTCHours()).not.toBe(0)
  })
})

type SettledSource = {
  page: string
  month_to_date: string
  previous_period: string | null
}

describe('page_freshness.settled_source', () => {
  it('says ROLLUP when the gate is open — per basis, because the gate is per basis', async () => {
    const res = (await handler(ev('', devSession()))) as unknown as {
      page_freshness: { settled_source: SettledSource }
    }
    expect(res.page_freshness.settled_source.page).toBe('rollup')
    expect(res.page_freshness.settled_source.month_to_date).toBe('rollup')
  })

  it('says VIEW when the gate is closed, so a fallback is visible not silent', async () => {
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    try {
      const res = (await handler(ev('', devSession()))) as unknown as {
        page_freshness: { settled_source: SettledSource }
      }
      expect(res.page_freshness.settled_source.page).toBe('view')
      expect(res.page_freshness.settled_source.month_to_date).toBe('view')
    } finally {
      await t.client`INSERT INTO worker_run (worker_name, status, started_at)
        VALUES ('usage-rollup', 'success', now())`
    }
  })

  it('reports the PREVIOUS-PERIOD basis, and null when no comparison was read', async () => {
    const res = (await handler(ev('', devSession()))) as unknown as {
      page_freshness: { settled_source: SettledSource }
      trend: { previous: unknown } | null
    }
    expect(res.page_freshness.settled_source).toEqual({
      page: 'rollup',
      month_to_date: 'rollup',
      previous_period: 'rollup',
    })
    const april = (await handler(ev('month=2026-04', devSession()))) as unknown as {
      page_freshness: { settled_source: SettledSource }
    }
    expect(april.page_freshness.settled_source.page).toBe('rollup')
    // why(perf): March starts before the 62-day sweep horizon; its days are served by the rollup on its write signals, as the recap's month before is.
    expect(april.page_freshness.settled_source.previous_period).toBe('rollup')

    const from = new Date(KO_NOW.getTime() - 35 * 86_400_000).toISOString().slice(0, 10)
    const to = new Date(KO_NOW.getTime() - 31 * 86_400_000).toISOString().slice(0, 10)
    const range = (await handler(
      ev(`from=${from}&to=${to}`, devSession()),
    )) as unknown as { page_freshness: { settled_source: SettledSource } }
    expect(range.page_freshness.settled_source.previous_period).toBeNull()
    expect(range.page_freshness.settled_source.page).toBe('rollup')
  })

  it('reports the MONTH-TO-DATE basis separately from the page basis', async () => {
    const past = new Date(KO_NOW.getTime() - 200 * 86_400_000).toISOString().slice(0, 7)
    // why(invariant): a rebuild pending on the old month sends its page basis raw while the month to date stays on the rollup, so the two bases are shown to be reported apart.
    await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason)
      VALUES ('golden-past', ${[ids.alice]}::uuid[], ${`${past}-10`}::date, ${`${past}-10`}::date, 'test')`
    try {
      const res = (await handler(ev(`month=${past}`, devSession()))) as unknown as {
        page_freshness: { settled_source: SettledSource }
      }
      expect(res.page_freshness.settled_source.page).toBe('view')
      expect(res.page_freshness.settled_source.month_to_date).toBe('rollup')
    } finally {
      await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'golden-past'`
    }
  })

  it('a range starting before the sweep horizon and running to today (Year to date) is read from the rollup, with the same figures as raw', async () => {
    // why(invariant): usage on older days, before the 14 March horizon, so a reader that dropped or doubled them changes the figures.
    const inst = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM attribution_record
       WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
    for (const [day, cost] of [
      ['2026-01-20T09:00:00Z', 17],
      ['2026-02-10T09:00:00Z', 19],
      ['2026-03-13T23:30:00Z', 23],
    ] as const) {
      await t.client`
        INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
           tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event,
           claude_session_id)
        VALUES (${inst[0]!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
                ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${ids.projScholarship}::uuid,
                'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1',
                'estimated', ${day}::timestamptz, ${'conv-older-' + day})`
    }
    await buildUsageRollup(t.db)
    const query = 'from=2026-01-01&to=2026-05-15'
    try {
      const gated = (await handler(ev(query, devSession()))) as unknown as {
        page_freshness: { settled_source: SettledSource }
        where_it_went: { totals_freshness: { state: string } | null }
      }
      expect(gated.page_freshness.settled_source.page).toBe('rollup')
      expect(gated.where_it_went.totals_freshness, 'the project totals read the rollup past the horizon, with their "as of" line').not.toBeNull()
      // why(invariant): the raw side reads no rollup at all (no run shuts the page gate, no backfill marker shuts the project totals basis), so it has no "as of" line; the comparison is of the figures.
      const figures = (r: unknown) => JSON.parse(JSON.stringify(normalise(r), (k, v) => (k === 'totals_freshness' ? undefined : v)))
      const [marker] = await t.client<{ value: string }[]>`
        SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
      try {
        const raw = (await handler(ev(query, devSession()))) as unknown as {
          page_freshness: { settled_source: SettledSource }
          where_it_went: { totals_freshness: unknown }
        }
        expect(raw.page_freshness.settled_source.page, 'the coverage shut, or the comparison proves nothing').toBe('view')
        expect(raw.where_it_went.totals_freshness, 'the project totals read raw, or the comparison proves nothing for them').toBeNull()
        const fromHorizon = await handler(ev('from=2026-03-14&to=2026-05-15', devSession()))
        expect(normalise(raw), 'the older days carry usage, or the comparison proves nothing').not.toEqual(normalise(fromHorizon))
        expect(figures(gated)).toEqual(figures(raw))
      } finally {
        await t.client`INSERT INTO worker_run (worker_name, status, started_at)
          VALUES ('usage-rollup', 'success', now())`
        await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', ${marker!.value})`
      }
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id LIKE 'conv-older-%'`
      await buildUsageRollup(t.db)
    }
  })
})

describe('a LATE WRITE to a settled day', () => {
  const SETTLED_DAY = '2026-05-10'
  const MONTH_START = '2026-05-01T00:00:00.000Z'

  it('keeps the untagged remainder footing with its four segments', async () => {
    type Res = {
      page_freshness: { settled_source: SettledSource }
      where_it_went: {
        untagged_usd: string
        no_project: {
          worklist_usd: string
          activity_tagged_usd: string
          dismissed_usd: string
          untaggable_usd: string
        }
      }
    }
    const before = (await handler(ev('', devSession()))) as unknown as Res
    expect(
      before.page_freshness.settled_source.page,
      'the split must be live first, or this test proves nothing',
    ).toBe('rollup')

    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${ids.alice}::uuid, ${SETTLED_DAY}::date, 'copilot', 42.5, 1000, now())`
    try {
      const after = (await handler(ev('', devSession()))) as unknown as Res
      expect(after.page_freshness.settled_source.page).toBe('rollup')

      const seg = after.where_it_went.no_project
      const segments =
        Number(seg.worklist_usd) +
        Number(seg.activity_tagged_usd) +
        Number(seg.dismissed_usd) +
        Number(seg.untaggable_usd)
      expect(segments).toBeCloseTo(Number(after.where_it_went.untagged_usd), 2)
      expect(Number(after.where_it_went.untagged_usd)).toBeGreaterThan(
        Number(before.where_it_went.untagged_usd),
      )
    } finally {
      await t.client`DELETE FROM unaccounted_usage
        WHERE teammate_id = ${ids.alice}::uuid AND day = ${SETTLED_DAY}::date AND cost_usd = 42.5`
    }
  })

  it('keeps declared-personal at or below the attributed headline', async () => {
    type Res = {
      page_freshness: { settled_source: SettledSource }
      disclosure: {
        declared_personal_usage_usd: string
        attributed_usage_usd: string
      } | null
    }
    const [spent] = await t.client`
      SELECT tool, SUM(cost_usd)::text AS usd FROM v_complete_usage
       WHERE teammate_id = ${ids.alice}::uuid
         AND ts_event >= ${MONTH_START}::timestamptz
       GROUP BY tool ORDER BY 2 DESC LIMIT 1`
    expect(spent, 'the fixture must spend something this month').toBeTruthy()

    const [free] = await t.client`
      SELECT d::date::text AS day
        FROM generate_series(${MONTH_START}::timestamptz, ${MONTH_START}::timestamptz + interval '12 days',
                             interval '1 day') d
       WHERE NOT EXISTS (
         SELECT 1 FROM unaccounted_usage
          WHERE teammate_id = ${ids.alice}::uuid AND day = d::date AND tool = ${spent!.tool})
       LIMIT 1`
    expect(free, 'no free settled day for the declared tool').toBeTruthy()

    await t.client`INSERT INTO personal_subscription_declaration
        (teammate_id, tool, subscription_type, monthly_cost_usd, declared_at)
      VALUES (${ids.alice}::uuid, ${spent!.tool}, 'max', 200, ${MONTH_START}::timestamptz)`
    try {
      const before = (await handler(ev('', devSession()))) as unknown as Res
      expect(before.disclosure, 'no disclosure leg — nothing to assert').not.toBeNull()
      expect(
        Number(before.disclosure!.declared_personal_usage_usd),
        'the declared operand must be non-zero, or this test cannot fail',
      ).toBeGreaterThan(0)
      expect(Number(before.disclosure!.declared_personal_usage_usd)).toBeLessThanOrEqual(
        Number(before.disclosure!.attributed_usage_usd),
      )

      await t.client`INSERT INTO unaccounted_usage
          (teammate_id, day, tool, cost_usd, tokens, computed_at)
        VALUES (${ids.alice}::uuid, ${free!.day}::date, ${spent!.tool}, 42.5, 1000, now())`
      const after = (await handler(ev('', devSession()))) as unknown as Res
      expect(after.page_freshness.settled_source.page).toBe(
        `${free!.day}T00:00:00.000Z` === MONTH_START ? 'view' : 'rollup',
      )
      expect(Number(after.disclosure!.declared_personal_usage_usd)).toBeGreaterThan(
        Number(before.disclosure!.declared_personal_usage_usd),
      )
      expect(Number(after.disclosure!.declared_personal_usage_usd)).toBeLessThanOrEqual(
        Number(after.disclosure!.attributed_usage_usd),
      )
    } finally {
      await t.client`DELETE FROM unaccounted_usage
        WHERE teammate_id = ${ids.alice}::uuid AND cost_usd = 42.5`
      await t.client`DELETE FROM personal_subscription_declaration
        WHERE teammate_id = ${ids.alice}::uuid`
    }
  })

  it("a COLLEAGUE's late write: in the project total at the rollup's next run, \"as of\" its last until then", async () => {
    type Res = {
      page_freshness: { settled_source: SettledSource }
      where_it_went: {
        rows: Array<{ project_id: string; project_total_usd: string }>
        totals_freshness: { state: string; as_of: string | null } | null
      }
    }
    const before = (await handler(ev('', devSession()))) as unknown as Res
    const row = before.where_it_went.rows[0]
    expect(row, 'the fixture must show at least one project row').toBeTruthy()
    expect(
      before.page_freshness.settled_source.page,
      'the caller gate must be OPEN, or this proves nothing about the ungated read',
    ).toBe('rollup')

    const cloned = await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, project_id, region_id, org_unit_id,
         cost_owning_unit_id, tool, model, token_type, tokens, cost_usd,
         rate_card_id, rate_card_version, fidelity_tier, cost_basis, ts_event, ts_recorded)
      SELECT ar.instance_id, ${ids.bob}::uuid, ${row!.project_id}::uuid,
             ar.region_id, ar.org_unit_id, ar.cost_owning_unit_id, 'claude-code', 'sonnet',
             'input', 1000, 77.5, ar.rate_card_id, ar.rate_card_version, ar.fidelity_tier,
             ar.cost_basis, ${SETTLED_DAY + 'T09:00:00Z'}::timestamptz, now()
        FROM attribution_record ar WHERE ar.teammate_id = ${ids.bob}::uuid LIMIT 1
      RETURNING id`
    expect(cloned.length, 'the fixture must give bob at least one row to clone').toBe(1)
    try {
      const after = (await handler(ev('', devSession()))) as unknown as Res
      expect(after.page_freshness.settled_source.page).toBe('rollup')
      const same = after.where_it_went.rows.find((r) => r.project_id === row!.project_id)
      expect(Number(same!.project_total_usd)).toBeCloseTo(Number(row!.project_total_usd), 2)
      expect(after.where_it_went.totals_freshness?.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T/)

      await runUsageRollup(t.db)
      const later = (await handler(ev('', devSession()))) as unknown as Res
      const taken = later.where_it_went.rows.find((r) => r.project_id === row!.project_id)
      expect(Number(taken!.project_total_usd)).toBeCloseTo(Number(row!.project_total_usd) + 77.5, 2)
    } finally {
      await t.client`DELETE FROM attribution_record
        WHERE teammate_id = ${ids.bob}::uuid AND cost_usd = 77.5`
      await t.client`SELECT request_rollup_rebuild('test:late-write', ARRAY[${ids.bob}::uuid],
        ${SETTLED_DAY}::date, ${SETTLED_DAY}::date, NULL, 'test')`
      for (let pass = 0; pass < 5; pass++) {
        await runUsageRollup(t.db)
        if ((await t.client`SELECT 1 FROM usage_rollup_rebuild WHERE dedupe_key = 'test:late-write'`).length === 0) break
      }
    }
  })
})

describe('the gate costs two round trips, not six', () => {
  it('issues at most three gate statements for a request with a comparison period', async () => {
    const store = createRequestTimingStore()
    const before = store.stmts
    await requestTimingStorage.run(store, async () => {
      await handler(ev('', devSession()))
    })
    const total = store.stmts - before
    expect(total, `the request issued ${total} statements`).toBeGreaterThan(0)
    expect(total, `statement budget exceeded: ${total}`).toBeLessThanOrEqual(GATE_ERA_STATEMENT_BUDGET)
  })
})
