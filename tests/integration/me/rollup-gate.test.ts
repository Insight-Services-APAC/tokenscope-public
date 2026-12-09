// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  resolveRollupGate,
  resolveRollupCoverage,
  resolveRollupGates,
  resolveClosedWindowGates,
  MAX_RUN_AGE_MINUTES,
  type RollupGate,
} from '../../../server/usage/rollup-gate'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'
import { SOURCE_WRITE_TABLES } from '../../../server/usage/source-writes'

let t: TestDb

const TEAMMATE = '9a1e0000-0000-4000-8000-0000000000f1'
const OTHER = '9a1e0000-0000-4000-8000-0000000000f2'
const REGION = '9a1e0000-0000-4000-8000-00000000000a'
const UNIT = '9a1e0000-0000-4000-8000-00000000000b'
const INSTANCE = '9a1e0000-0000-4000-8000-00000000000c'
const PROJECT = '9a1e0000-0000-4000-8000-00000000000d'
const NOW_ISO = '2026-05-15T12:00:00.000Z'
const TODAY = '2026-05-15'
const WINDOW_START = '2026-05-01T00:00:00.000Z'

const servesFromRollup = (gate: RollupGate | null, day: string) => gate !== null && gate.settledThrough >= day

async function setMarkers(opts: {
  backfill?: boolean
  wideThrough?: string | null
  runMinutesAgo?: number | null
  wideDays?: number | null
}) {
  await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup'`
  await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
  if (opts.backfill !== false) {
    await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup','backfill-complete', now()::text)`
  }
  if (opts.wideThrough !== null) {
    await t.client`INSERT INTO kv_store (mount, key, value)
      VALUES ('usage-rollup','wide-through', ${opts.wideThrough ?? TODAY})`
    if (opts.wideDays !== null) {
      await t.client`INSERT INTO kv_store (mount, key, value)
        VALUES ('usage-rollup','wide-days', ${String(opts.wideDays ?? REFRESH_DAYS)})`
    }
  }
  if (opts.runMinutesAgo !== null) {
    await t.client`INSERT INTO worker_run (worker_name, status, started_at)
      VALUES ('usage-rollup','success', now() - (${String(opts.runMinutesAgo ?? 1)} || ' minutes')::interval)`
  }
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO region (id, code, display_name)
    VALUES (${REGION}::uuid, 'gate-test', 'Gate Test') ON CONFLICT (id) DO NOTHING`
  await t.client`INSERT INTO org_unit
      (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${UNIT}::uuid, ${REGION}::uuid, 'gatetest'::ltree, 'gate-test', 'Gate Test',
            'business_unit', true) ON CONFLICT (id) DO NOTHING`
  for (const [id, tag] of [[TEAMMATE, 'me'], [OTHER, 'other']] as const) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id)
      VALUES (${id}::uuid, ${'oid-gate-' + tag}, ${'gate-' + tag + '@example.test'},
              ${'Gate ' + tag}, ${REGION}::uuid, ${UNIT}::uuid)
      ON CONFLICT (id) DO NOTHING`
  }
  await t.client`INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, project_code_hash, tool,
       session_token_hash, region_id, org_unit_id, cost_owning_unit_id)
    VALUES (${INSTANCE}::uuid, 'oid-gate-me', ${TEAMMATE}::uuid, 'gate-hash', 'claude-code',
            'gate-token-hash', ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid)
    ON CONFLICT (instance_id) DO NOTHING`
  await t.client`INSERT INTO project
      (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES (${PROJECT}::uuid, 'P-GATE', 'gate-hash', 'Gate Project', 'billable',
            ${REGION}::uuid, ${UNIT}::uuid)
    ON CONFLICT (id) DO NOTHING`
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await setMarkers({})
  const mine = [TEAMMATE, OTHER]
  await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM usage_rollup_slice`
  await t.client`DELETE FROM usage_rollup_rebuild`
  await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM provider_usage_fact WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM m365_session WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM m365_person_day WHERE teammate_id = ANY(${mine}::uuid[])`
  await t.client`DELETE FROM m365_detail_fetch WHERE teammate_id = ANY(${mine}::uuid[])`
})

describe('resolveRollupGate', () => {
  it('OPENS when coverage is provable — otherwise the split is dead code', async () => {
    const gate = await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)
    expect(gate).not.toBeNull()
    expect(gate!.todayUtc).toBe(TODAY)
    expect(gate!.settledThrough).toBe('2026-05-14')
  })

  it('CLOSES when the backfill never completed', async () => {
    await setMarkers({ backfill: false })
    expect(await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
  })

  it('CLOSES when no wide sweep is recorded', async () => {
    await setMarkers({ wideThrough: null })
    expect(await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
  })

  it('CLOSES when the last wide sweep is older than a day', async () => {
    await setMarkers({ wideThrough: '2026-05-13' })
    expect(await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
  })

  it('stays OPEN when the sweep ran yesterday — the pre-03:00-UTC window', async () => {
    await setMarkers({ wideThrough: '2026-05-14' })
    expect(await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).not.toBeNull()
  })

  it('CLOSES when the worker has not succeeded recently — the stalled-worker case', async () => {
    await setMarkers({ runMinutesAgo: MAX_RUN_AGE_MINUTES + 5 })
    expect(await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
  })

  it('CLOSES when there is no successful run at all', async () => {
    await setMarkers({ runMinutesAgo: null })
    expect(await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
  })

  it('CLOSES when the window reaches past the sweep horizon', async () => {
    const beyond = new Date(Date.parse(`${TODAY}T00:00:00.000Z`) - (REFRESH_DAYS + 1) * 86_400_000)
    expect(await resolveRollupGate(t.db, { startIso: beyond.toISOString(), endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
    await setMarkers({ wideDays: REFRESH_DAYS + 30 })
    expect(await resolveRollupGate(t.db, { startIso: beyond.toISOString(), endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
    await setMarkers({})
  })

  it('trusts the width the last sweep certified, not REFRESH_DAYS alone (issue 751)', async () => {
    const start = new Date(Date.parse(`${TODAY}T00:00:00.000Z`) - 50 * 86_400_000).toISOString()
    const w = { startIso: start, endIso: NOW_ISO }
    await setMarkers({ wideDays: null })
    expect(await resolveRollupGate(t.db, w, NOW_ISO, TEAMMATE)).toBeNull()
    await setMarkers({})
    expect(await resolveRollupGate(t.db, w, NOW_ISO, TEAMMATE)).not.toBeNull()
  })

  it('uses the REQUEST clock, not the wall clock, for the boundary', async () => {
    const gate = await resolveRollupGate(t.db, { startIso: '2026-05-10T00:00:00.000Z', endIso: '2026-05-12T08:00:00.000Z' }, '2026-05-12T08:00:00.000Z', TEAMMATE)
    expect(gate?.todayUtc).toBe('2026-05-12')
    expect(gate?.settledThrough).toBe('2026-05-11')
  })

  it('a STALE settled day is read live: the boundary moves to the day before it (issue 751)', async () => {
    const day = '2026-05-10'
    await t.client`INSERT INTO usage_rollup_daily
        (day, teammate_id, tool, usage_provenance, cost_usd, tokens, record_count, refresh_at)
      VALUES (${day}::date, ${TEAMMATE}::uuid, 'claude-code', 'otel-emitted', 1, 1, 1,
              now() - interval '1 hour')`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
      'a materialised, current day must leave the boundary at yesterday',
    ).toEqual({ settledThrough: '2026-05-14', todayUtc: TODAY })

    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, ${day}::date, 'copilot', 1, 1, now())`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).toEqual({ settledThrough: '2026-05-09', todayUtc: TODAY })
  })

  it('a STALE FIRST DAY of the window closes the gate: nothing before it is left for the rollup', async () => {
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, '2026-05-01'::date, 'copilot', 1, 1, now())`
    expect(await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)).toBeNull()
  })

  it('a stale SECOND day leaves a one-day rollup arm: the cut-off is strict', async () => {
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, '2026-05-02'::date, 'copilot', 1, 1, now())`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).toEqual({ settledThrough: '2026-05-01', todayUtc: TODAY })
  })

  it('TWO stale days: the boundary moves before the EARLIER one', async () => {
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, '2026-05-12'::date, 'copilot', 1, 1, now()),
             (${TEAMMATE}::uuid, '2026-05-06'::date, 'copilot', 1, 1, now())`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).toEqual({ settledThrough: '2026-05-05', todayUtc: TODAY })
  })

  it('a stale TODAY does not close the gate — today never comes from the rollup', async () => {
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, ${TODAY}::date, 'copilot', 1, 1, now())`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).toEqual({ settledThrough: '2026-05-14', todayUtc: TODAY })
  })

  it("another teammate's lag does not close MY gate", async () => {
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${OTHER}::uuid, '2026-05-10'::date, 'copilot', 1, 1, now())`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).toEqual({ settledThrough: '2026-05-14', todayUtc: TODAY })
  })

  it('CLOSES on a PENDING REFRESH REQUEST — the invalidation no timestamp carries', async () => {
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${TEAMMATE}::uuid)`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).toBeNull()
  })

  it("a pending refresh for SOMEONE ELSE does not close my gate", async () => {
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${OTHER}::uuid)`
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).not.toBeNull()
  })

  describe('a pending REBUILD REQUEST', () => {
    const open = async () =>
      resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)
    const request = async (people: string[] | null, first = '2026-05-10', last = '2026-05-10', key = 'gate-test') => {
      await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason)
        VALUES (${key}, ${people}::uuid[], ${first}::date, ${last}::date, 'test')`
    }

    it('moves MY boundary to before its first day when it names me', async () => {
      await request([OTHER, TEAMMATE])
      expect(await open()).toEqual({ settledThrough: '2026-05-09', todayUtc: TODAY })
    })

    it('moves my boundary when it is for everyone', async () => {
      await request(null)
      expect(await open()).toEqual({ settledThrough: '2026-05-09', todayUtc: TODAY })
    })

    it('does not move my boundary when it names only someone else', async () => {
      await request([OTHER])
      expect(await open()).toEqual({ settledThrough: '2026-05-14', todayUtc: TODAY })
    })

    it('CLOSES the gate when its first day is the window\'s first day, or earlier', async () => {
      await request([TEAMMATE], '2026-04-20', '2026-05-03')
      expect(await open()).toBeNull()
    })

    it('a request whose days all lie before the window changes nothing', async () => {
      await request([TEAMMATE], '2026-04-01', '2026-04-30')
      expect(await open()).toEqual({ settledThrough: '2026-05-14', todayUtc: TODAY })
    })

    it('a request for today only changes nothing: today is never from the rollup', async () => {
      await request([TEAMMATE], TODAY, TODAY)
      expect(await open()).toEqual({ settledThrough: '2026-05-14', todayUtc: TODAY })
    })

    it('the EARLIEST of several requests, and of a stale day, decides', async () => {
      await request([TEAMMATE], '2026-05-12', '2026-05-12', 'a')
      await request(null, '2026-05-07', '2026-05-08', 'b')
      await t.client`INSERT INTO unaccounted_usage
          (teammate_id, day, tool, cost_usd, tokens, computed_at)
        VALUES (${TEAMMATE}::uuid, '2026-05-09'::date, 'copilot', 1, 1, now())`
      expect(await open()).toEqual({ settledThrough: '2026-05-06', todayUtc: TODAY })
      await t.client`INSERT INTO unaccounted_usage
          (teammate_id, day, tool, cost_usd, tokens, computed_at)
        VALUES (${TEAMMATE}::uuid, '2026-05-04'::date, 'copilot', 1, 1, now())`
      expect(await open()).toEqual({ settledThrough: '2026-05-03', todayUtc: TODAY })
    })

    it('a PENDING REFRESH still closes the gate: that queue names no day', async () => {
      await request([TEAMMATE])
      await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${TEAMMATE}::uuid)`
      expect(await open()).toBeNull()
    })
  })

  describe('what proves a write was taken', () => {
    const day = '2026-05-10'
    const open = async () =>
      resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE)
    const write = async () => {
      await t.client`INSERT INTO unaccounted_usage
          (teammate_id, day, tool, cost_usd, tokens, computed_at)
        VALUES (${TEAMMATE}::uuid, ${day}::date, 'copilot', 1, 1, now() - interval '5 minutes')`
      expect(servesFromRollup(await open(), day), 'the write must be stale before any proof exists').toBe(false)
    }
    const slice = async (tool: string, at: string) => {
      await t.client.unsafe(
        `INSERT INTO usage_rollup_slice (day, tool, rebuilt_at, sessions_at) VALUES ('${day}'::date, '${tool}', ${at}, ${at})`,
      )
    }
    const cell = async (teammate: string, tool: string, at: string) => {
      await t.client.unsafe(
        `INSERT INTO usage_rollup_daily
           (day, teammate_id, tool, usage_provenance, cost_usd, tokens, record_count, refresh_at, sessions_at)
         VALUES ('${day}'::date, '${teammate}'::uuid, '${tool}', 'api-reconciled', 1, 1, 1, ${at}, ${at})`,
      )
    }

    it('the slice (day, tool) rebuilt for everyone AFTER the write opens the gate, with no cell of mine rewritten', async () => {
      await write()
      await cell(TEAMMATE, 'copilot', `now() - interval '1 hour'`)
      expect(servesFromRollup(await open(), day)).toBe(false)
      await slice('copilot', 'now()')
      expect(servesFromRollup(await open(), day)).toBe(true)
    })

    it('a slice rebuilt to EMPTY is proof too: no cell of mine exists at all', async () => {
      await write()
      await slice('copilot', 'now()')
      expect(servesFromRollup(await open(), day)).toBe(true)
    })

    it('a whole-day rebuild (tool \'\') certifies every tool of the day', async () => {
      await write()
      await slice('', 'now()')
      expect(servesFromRollup(await open(), day)).toBe(true)
    })

    it('a slice rebuilt BEFORE the write, or inside the one-minute margin, proves nothing', async () => {
      await write()
      await slice('copilot', `now() - interval '10 minutes'`)
      expect(servesFromRollup(await open(), day)).toBe(false)
      await t.client`UPDATE usage_rollup_slice SET rebuilt_at = now() - interval '4 minutes 30 seconds',
                                                    sessions_at = now() - interval '4 minutes 30 seconds'`
      expect(servesFromRollup(await open(), day)).toBe(false)
    })

    it('a stamp from a previous-release worker (no sessions_at) proves nothing (mig 0205)', async () => {
      await write()
      await t.client.unsafe(
        `INSERT INTO usage_rollup_slice (day, tool, rebuilt_at) VALUES ('${day}'::date, 'copilot', now())`,
      )
      await t.client.unsafe(
        `INSERT INTO usage_rollup_daily
           (day, teammate_id, tool, usage_provenance, cost_usd, tokens, record_count, refresh_at)
         VALUES ('${day}'::date, '${TEAMMATE}'::uuid, 'copilot', 'api-reconciled', 1, 1, 1, now())`,
      )
      expect(servesFromRollup(await open(), day)).toBe(false)
      await t.client`UPDATE usage_rollup_slice SET sessions_at = now() - interval '10 minutes'`
      expect(servesFromRollup(await open(), day)).toBe(false)
      await t.client`UPDATE usage_rollup_slice SET sessions_at = now()`
      expect(servesFromRollup(await open(), day)).toBe(true)
    })

    it('the slice of ANOTHER TOOL on the same day proves nothing about this one', async () => {
      await write()
      await slice('claude-code', 'now()')
      expect(servesFromRollup(await open(), day)).toBe(false)
    })

    it('my own cell of that tool rewritten after the write opens the gate (a rebuild of me alone)', async () => {
      await write()
      await cell(TEAMMATE, 'copilot', 'now()')
      expect(servesFromRollup(await open(), day)).toBe(true)
    })

    it('my own FRESH cell of ANOTHER tool proves nothing about this one', async () => {
      await write()
      await cell(TEAMMATE, 'claude-code', 'now()')
      expect(servesFromRollup(await open(), day)).toBe(false)
    })

    it("a colleague's fresh cell of the same tool proves nothing about mine", async () => {
      await write()
      await cell(OTHER, 'copilot', 'now()')
      expect(servesFromRollup(await open(), day)).toBe(false)
    })
  })

  it("another teammate's FRESH cell cannot certify my stale day", async () => {
    const day = '2026-05-10'
    await t.client`INSERT INTO usage_rollup_daily
        (day, teammate_id, tool, usage_provenance, cost_usd, tokens, record_count, refresh_at)
      VALUES (${day}::date, ${OTHER}::uuid, 'claude-code', 'otel-emitted', 1, 1, 1, now())`
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, ${day}::date, 'copilot', 1, 1, now() - interval '5 minutes')`
    expect(
      servesFromRollup(
        await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
        day,
      ),
    ).toBe(false)
  })

  it('a lag OUTSIDE the requested window does not close the gate', async () => {
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, '2026-05-10'::date, 'copilot', 1, 1, now())`
    const earlier = { startIso: '2026-04-20T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' }
    expect(await resolveRollupGate(t.db, earlier, NOW_ISO, TEAMMATE)).not.toBeNull()
    expect(
      await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
    ).toEqual({ settledThrough: '2026-05-09', todayUtc: TODAY })
  })

  describe('EVERY source arm makes its day read live', () => {
    const DAY = '2026-05-10'

    async function materialise() {
      await t.client`INSERT INTO usage_rollup_daily
          (day, teammate_id, tool, usage_provenance, cost_usd, tokens, record_count, refresh_at)
        VALUES (${DAY}::date, ${TEAMMATE}::uuid, 'claude-code', 'otel-emitted', 1, 1, 1,
                now() - interval '1 hour')`
      expect(
        servesFromRollup(
          await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
          DAY,
        ),
        'the day must come from the rollup before the write, or the case proves nothing',
      ).toBe(true)
    }

    const shut = async () =>
      expect(
        servesFromRollup(
          await resolveRollupGate(t.db, { startIso: WINDOW_START, endIso: NOW_ISO }, NOW_ISO, TEAMMATE),
          DAY,
        ),
      ).toBe(false)

    it('attribution_record — the primary OTel lane', async () => {
      await materialise()
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
           tool, model, token_type, tokens, cost_usd, rate_card_id, rate_card_version,
           fidelity_tier, cost_basis, ts_event, ts_recorded)
        VALUES (${INSTANCE}::uuid, ${TEAMMATE}::uuid, ${PROJECT}::uuid, ${REGION}::uuid,
                ${UNIT}::uuid, ${UNIT}::uuid, 'claude-code', 'sonnet', 'input', 10, 1,
                gen_random_uuid(), 1, 'tier-1', 'estimated',
                ${DAY + 'T09:00:00Z'}::timestamptz, now())`
      await shut()
    })

    it('actual_spend — the provider daily total', async () => {
      await materialise()
      await t.client`INSERT INTO actual_spend
          (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, pulled_at)
        VALUES (${TEAMMATE}::uuid, ${DAY}::date, 'claude-code', 0, 0, 1, 'api', now())`
      await shut()
    })

    it('provider_usage_fact — the API lane', async () => {
      await materialise()
      await t.client`INSERT INTO provider_usage_fact
          (teammate_id, date, tool, source, provider, cost_type, cost_usd, pulled_at)
        VALUES (${TEAMMATE}::uuid, ${DAY}::date, 'copilot', 'api', 'github',
                'premium_request', 1, now())`
      await shut()
    })

    it('reconciliation_record — the Copilot teammate-scope arm', async () => {
      await materialise()
      await t.client`INSERT INTO reconciliation_record
          (teammate_id, provider, enterprise_ref, period_date, category, scope,
           actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, computed_at)
        VALUES (${TEAMMATE}::uuid, 'github', 'ent', ${DAY}::date, 'copilot_interactive',
                'teammate', 1, 0, 1, 'indicative', 'untagged', now())`
      await shut()
    })

    it('unaccounted_usage — the remainder arm', async () => {
      await materialise()
      await t.client`INSERT INTO unaccounted_usage
          (teammate_id, day, tool, cost_usd, tokens, computed_at)
        VALUES (${TEAMMATE}::uuid, ${DAY}::date, 'copilot', 1, 1, now())`
      await shut()
    })

    it('m365_person_day — Microsoft credits per person (#709)', async () => {
      await materialise()
      await t.client`INSERT INTO m365_person_day (teammate_id, day, credits, pulled_at)
        VALUES (${TEAMMATE}::uuid, ${DAY}::date, 10, now())`
      await shut()
    })

    it('m365_session — a Microsoft session read or tagged (#709)', async () => {
      await materialise()
      await t.client`INSERT INTO m365_session (teammate_id, day, ms_row_id, credits, updated_at)
        VALUES (${TEAMMATE}::uuid, ${DAY}::date, 'r1', 5, now())`
      await shut()
    })

    it('m365_detail_fetch — a Microsoft session read that overran (#709)', async () => {
      await materialise()
      await t.client`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, overrun, fetched_at)
        VALUES (${TEAMMATE}::uuid, ${DAY}::date, 'done', 10, ARRAY['ms-gate'], true, now())`
      await shut()
    })

    it('the inventory the gate uses names exactly these eight tables', () => {
      expect([...SOURCE_WRITE_TABLES].sort()).toEqual(
        [
          'actual_spend',
          'attribution_record',
          'provider_usage_fact',
          'reconciliation_record',
          'm365_person_day',
          'm365_session',
          'm365_detail_fetch',
          'unaccounted_usage',
        ].sort(),
      )
    })
  })

  describe('batched resolution', () => {
    const WINDOWS = [
      { startIso: WINDOW_START, endIso: NOW_ISO },
      { startIso: '2026-05-05T00:00:00.000Z', endIso: '2026-05-12T00:00:00.000Z' },
      { startIso: '2026-04-20T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' },
      { startIso: '2026-01-01T00:00:00.000Z', endIso: '2026-02-01T00:00:00.000Z' },
    ]

    it('gives the SAME answer per window as resolving each alone', async () => {
      const one = []
      for (const w of WINDOWS) one.push(await resolveRollupGate(t.db, w, NOW_ISO, TEAMMATE))
      const coverage = await resolveRollupCoverage(t.db, NOW_ISO, TEAMMATE)
      const many = await resolveRollupGates(t.db, coverage, WINDOWS, NOW_ISO, TEAMMATE)
      expect(many).toEqual(one)
      expect(many.some((g) => g !== null), 'no window opened').toBe(true)
      expect(many.some((g) => g === null), 'no window closed').toBe(true)
    })

    it('keeps a per-window STALE verdict attached to its own window', async () => {
      const day = '2026-05-10'
      await t.client`INSERT INTO usage_rollup_daily
          (day, teammate_id, tool, usage_provenance, cost_usd, tokens, record_count, refresh_at)
        VALUES (${day}::date, ${TEAMMATE}::uuid, 'claude-code', 'otel-emitted', 1, 1, 1,
                now() - interval '1 hour')`
      await t.client`INSERT INTO unaccounted_usage
          (teammate_id, day, tool, cost_usd, tokens, computed_at)
        VALUES (${TEAMMATE}::uuid, ${day}::date, 'copilot', 1, 1, now())`

      const coverage = await resolveRollupCoverage(t.db, NOW_ISO, TEAMMATE)
      const [containsIt, endsBeforeIt] = await resolveRollupGates(
        t.db,
        coverage,
        [
          { startIso: WINDOW_START, endIso: NOW_ISO },
          { startIso: WINDOW_START, endIso: '2026-05-08T00:00:00.000Z' },
        ],
        NOW_ISO,
        TEAMMATE,
      )
      expect(containsIt, 'the window containing the stale day reads it live').toEqual({
        settledThrough: '2026-05-09',
        todayUtc: TODAY,
      })
      expect(endsBeforeIt, 'a window ending before it is untouched').toEqual({
        settledThrough: '2026-05-14',
        todayUtc: TODAY,
      })
    })

    it('asks NOTHING when coverage fails', async () => {
      await setMarkers({ backfill: false })
      expect(await resolveRollupCoverage(t.db, NOW_ISO, TEAMMATE)).toBeNull()
      expect(await resolveRollupGates(t.db, null, WINDOWS, NOW_ISO, TEAMMATE)).toEqual(
        WINDOWS.map(() => null),
      )
    })
  })
})

describe('resolveClosedWindowGates: a whole window older than the 62-day sweep horizon (February, read on 15 May)', () => {
  const FEB = { startIso: '2026-02-01T00:00:00.000Z', endIso: '2026-03-01T00:00:00.000Z' }
  const gates = async (w: { startIso: string; endIso: string }) =>
    resolveClosedWindowGates(t.db, await resolveRollupCoverage(t.db, NOW_ISO, TEAMMATE), [w], NOW_ISO, TEAMMATE, ['older'])

  it('is served by the rollup when no older day has a write the rollup has not taken', async () => {
    expect(await resolveRollupGate(t.db, FEB, NOW_ISO, TEAMMATE), 'the plain gate shuts at the horizon, or the case proves nothing').toBeNull()
    expect(await gates(FEB)).toEqual([{ settledThrough: '2026-05-14', todayUtc: TODAY }])
  })

  it('is read raw when an older day has a write the rollup has not taken', async () => {
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, '2026-02-10'::date, 'copilot', 1, 1, now())`
    expect(await gates(FEB)).toEqual([null])
  })

  it('is read raw when a rebuild for me is pending inside it, and not for one outside it', async () => {
    await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason)
      VALUES ('older-out', ${[TEAMMATE]}::uuid[], '2026-01-05'::date, '2026-01-06'::date, 'test')`
    expect(await gates(FEB)).toEqual([{ settledThrough: '2026-05-14', todayUtc: TODAY }])
    await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason)
      VALUES ('older-in', ${[TEAMMATE]}::uuid[], '2026-02-20'::date, '2026-02-20'::date, 'test')`
    expect(await gates(FEB)).toEqual([null])
  })

  it('is read raw when the coverage itself is shut', async () => {
    await setMarkers({ runMinutesAgo: null })
    expect(await gates(FEB)).toEqual([null])
  })

  describe('a window reaching across the horizon (1 March to 1 April)', () => {
    const MAR = { startIso: '2026-03-01T00:00:00.000Z', endIso: '2026-04-01T00:00:00.000Z' }
    const stale = async (day: string) => t.client`INSERT INTO unaccounted_usage
        (teammate_id, day, tool, cost_usd, tokens, computed_at)
      VALUES (${TEAMMATE}::uuid, ${day}::date, 'copilot', 1, 1, now())`

    it('is served by the rollup, its days inside the horizon on the plain gate', async () => {
      expect(await resolveRollupGate(t.db, MAR, NOW_ISO, TEAMMATE), 'the plain gate shuts at the horizon').toBeNull()
      expect(await gates(MAR)).toEqual([{ settledThrough: '2026-05-14', todayUtc: TODAY }])
    })

    it('a stale day inside the horizon moves the boundary to the day before it', async () => {
      await stale('2026-03-20')
      expect(await gates(MAR)).toEqual([{ settledThrough: '2026-03-19', todayUtc: TODAY }])
    })

    it('a stale first day of the horizon shuts it: the days after the older ones are not proven', async () => {
      await stale('2026-03-14')
      expect(await gates(MAR)).toEqual([null])
    })

    it('a stale older day sends the whole window raw', async () => {
      await stale('2026-03-05')
      expect(await gates(MAR)).toEqual([null])
    })

    it('a rebuild pending on an older day of the window sends it raw', async () => {
      await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason)
        VALUES ('older-mar', ${[TEAMMATE]}::uuid[], '2026-03-05'::date, '2026-03-05'::date, 'test')`
      expect(await gates(MAR)).toEqual([null])
    })
  })

  describe('a window running from before the horizon to now (1 January to now: Year to date)', () => {
    const YTD = { startIso: '2026-01-01T00:00:00.000Z', endIso: NOW_ISO }

    it('is served by the rollup up to the settled day, the plain gate of the horizon onwards', async () => {
      expect(await resolveRollupGate(t.db, YTD, NOW_ISO, TEAMMATE), 'the plain gate shuts at the horizon').toBeNull()
      expect(await gates(YTD)).toEqual([{ settledThrough: '2026-05-14', todayUtc: TODAY }])
    })

    it('a stale older day sends the whole window raw', async () => {
      await t.client`INSERT INTO unaccounted_usage
          (teammate_id, day, tool, cost_usd, tokens, computed_at)
        VALUES (${TEAMMATE}::uuid, '2026-02-10'::date, 'copilot', 1, 1, now())`
      expect(await gates(YTD)).toEqual([null])
    })

    it('a rebuild pending on an older day of the window sends it raw', async () => {
      await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason)
        VALUES ('older-ytd', ${[TEAMMATE]}::uuid[], '2026-01-20'::date, '2026-01-20'::date, 'test')`
      expect(await gates(YTD)).toEqual([null])
    })

    it('a window starting part way through a day is read raw', async () => {
      expect(await gates({ startIso: '2026-01-01T06:00:00.000Z', endIso: NOW_ISO })).toEqual([null])
    })
  })

  it('a window inside the horizon is the plain gate', async () => {
    const inside = { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' }
    expect(await gates(inside)).toEqual([await resolveRollupGate(t.db, inside, NOW_ISO, TEAMMATE)])
  })
})
