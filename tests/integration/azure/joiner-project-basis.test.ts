// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { tagSessionTx } from '../../../server/utils/tag-session'
import { WATERMARK_LOOKBACK_MS, type TelemetryReader, type UsageRecord } from '../../../server/azure/reader'

type TagTx = Parameters<typeof tagSessionTx>[0]

let t: TestDb

class StubReader {
  constructor(public readonly map: Map<string, UsageRecord[]>) {}
  async getSessionUsage(sessionId: string, sinceTsEvent?: Date): Promise<UsageRecord[]> {
    const all = this.map.get(sessionId) ?? []
    if (!sinceTsEvent) return all
    const cutoff = sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS
    return all.filter((u) => new Date(u.tsEvent).getTime() > cutoff)
  }
}

const REGION = '9b1e0000-0000-4000-8000-000000000001'
const OU = '9b1e0000-0000-4000-8000-000000000002'
const DEV = '9b1e0000-0000-4000-8000-000000000003'
const INST = '9b1e0000-0000-4000-8000-000000000004'
const MINE = '9b1e0000-0000-4000-8000-000000000011'
const THEIRS = '9b1e0000-0000-4000-8000-000000000012'
const ENDED = '9b1e0000-0000-4000-8000-000000000013'

let minute = 0
function span(o: { conv: string; runId: string; hash?: string }): UsageRecord {
  minute += 1
  return {
    tokens: 1000,
    tokenType: 'output',
    model: 'claude-fable-5',
    tsEvent: `2026-07-02T09:${String(minute).padStart(2, '0')}:00Z`,
    sourceRunId: o.runId,
    claudeSessionId: o.conv,
    lawCostUsd: 1.5,
    ...(o.hash === undefined ? {} : { projectCodeHash: o.hash }),
  }
}

async function join(records: UsageRecord[]) {
  const reader = new StubReader(new Map([[INST, records]])) as unknown as TelemetryReader
  return runReadJoiner(t.db, reader, { sessionIds: [INST] })
}

async function written(runId: string): Promise<{ project: string | null; basis: string | null }> {
  const [r] = await t.client<{ project: string | null; basis: string | null }[]>`
    SELECT p.code AS project, ar.project_basis AS basis
      FROM attribution_record ar LEFT JOIN project p ON p.id = ar.project_id
     WHERE ar.source_run_id = ${runId}`
  expect(r, `no ledger row for ${runId}`).toBeDefined()
  return { project: r!.project, basis: r!.basis }
}

function tagProject(conv: string, projectVal: string | null) {
  return t.db.transaction((tx) =>
    tagSessionTx(
      tx as unknown as TagTx,
      DEV,
      conv,
      { setProject: true, projectVal, setActivity: false, activityVal: null },
      { actorSystem: 'test' },
    ),
  )
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION}', 'basis', 'Basis');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${OU}', '${REGION}', 'basis'::ltree, 'basis-bu', 'Basis BU', 'bu', TRUE);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${DEV}', 'oid-basis', 'dev@basis.test', '${REGION}', '${OU}');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date) VALUES
      ('${MINE}', 'B-MINE', 'h-b-mine', 'Mine', 'internal', '${REGION}', '${OU}', NULL),
      ('${THEIRS}', 'B-THEIRS', 'h-b-theirs', 'Theirs', 'internal', '${REGION}', '${OU}', NULL),
      ('${ENDED}', 'B-ENDED', 'h-b-ended', 'Ended', 'internal', '${REGION}', '${OU}', '2026-06-01T00:00:00Z');
    INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
      ('${MINE}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange),
      ('${ENDED}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash,
       ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id, attestation_state)
    VALUES
      -- The real device shape: enrolled with no project of its own ('attested' requires one).
      ('${INST}', 'oid-basis', 'dev@basis.test', '${DEV}', 'claude-code', 'hashBasis',
       '2026-07-01 00:00:00+00', '2026-07-31 23:59:00+00', '${REGION}', '${OU}', '${OU}', 'unassigned');
    -- Decisions already on record before the device's usage is read.
    INSERT INTO session_assignment (claude_session_id, teammate_id, project_id, source) VALUES
      ('conv-tagged', '${DEV}', '${MINE}', 'manual'),
      ('conv-tagged-theirs', '${DEV}', '${THEIRS}', 'manual');
    INSERT INTO session_assignment (claude_session_id, teammate_id, no_project, source) VALUES
      ('conv-none', '${DEV}', TRUE, 'manual');
    -- A dismissal is about an amount: one well above what this file's reads add, or the sweep
    -- of an outgrown dismissal (server/utils/stale-dismissals.ts) hands the session back to
    -- the ladder at the end of the very read under test.
    INSERT INTO session_assignment (claude_session_id, teammate_id, dismissed_at, dismissed_cost_usd, source) VALUES
      ('conv-dismissed', '${DEV}', now(), 50, 'manual');
  `)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the device reader writes the basis where it writes the project', () => {
  it('says which of the two brought an accepted project', async () => {
    await join([
      span({ conv: 'conv-claim', runId: 'claim', hash: 'h-b-mine' }),
      span({ conv: 'conv-tagged', runId: 'fallback' }),
    ])
    expect(await written('claim')).toEqual({ project: 'B-MINE', basis: 'repo-claim' })
    expect(await written('fallback')).toEqual({ project: 'B-MINE', basis: 'session-fallback' })
  })

  it('the gate is unchanged, and a row it refused says so', async () => {
    await join([
      span({ conv: 'conv-claim-theirs', runId: 'gate-claim', hash: 'h-b-theirs' }),
      span({ conv: 'conv-tagged-theirs', runId: 'gate-fallback' }),
    ])
    expect(await written('gate-claim')).toEqual({ project: null, basis: 'dropped-by-gate' })
    expect(await written('gate-fallback')).toEqual({ project: null, basis: 'dropped-by-gate' })
  })

  it('a session the person said is not on a project keeps saying so for later rows', async () => {
    await join([
      span({ conv: 'conv-none', runId: 'none' }),
      span({ conv: 'conv-dismissed', runId: 'dismissed' }),
    ])
    expect(await written('none')).toEqual({ project: null, basis: 'person-none' })
    expect(await written('dismissed')).toEqual({ project: null, basis: 'person-none' })
    const audits = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
       WHERE event_type IN ('attribution-unknown-project', 'attribution-spill-unauthorized')
         AND payload->>'project_code_hash' LIKE '\\_\\_%'`
    expect(Number(audits[0]!.n)).toBe(0)
  })

  it("the repository's own claim still comes first, as it does over a project tag", async () => {
    await join([span({ conv: 'conv-none', runId: 'none-with-claim', hash: 'h-b-mine' })])
    expect(await written('none-with-claim')).toEqual({ project: 'B-MINE', basis: 'repo-claim' })
  })

  it('writes no basis where nothing decided the row: the ladder does', async () => {
    await join([
      span({ conv: 'conv-untagged', runId: 'untagged' }),
      span({ conv: 'conv-unknown', runId: 'unknown', hash: 'h-b-nobody' }),
      span({ conv: 'conv-ended', runId: 'past-end', hash: 'h-b-ended' }),
    ])
    expect(await written('untagged')).toEqual({ project: null, basis: null })
    expect(await written('unknown')).toEqual({ project: null, basis: null })
    expect(await written('past-end')).toEqual({ project: null, basis: null })
  })

  it('follows the answer as it changes: "No budget", then a project', async () => {
    await join([span({ conv: 'conv-follow', runId: 'follow-first' })])
    expect(await written('follow-first')).toEqual({ project: null, basis: null })

    await tagProject('conv-follow', null)
    expect(await written('follow-first')).toEqual({ project: null, basis: 'person-none' })
    await join([span({ conv: 'conv-follow', runId: 'follow-later' })])
    expect(await written('follow-later')).toEqual({ project: null, basis: 'person-none' })

    await tagProject('conv-follow', MINE)
    expect(await written('follow-first')).toEqual({ project: 'B-MINE', basis: 'person-tag' })
    expect(await written('follow-later')).toEqual({ project: 'B-MINE', basis: 'person-tag' })
    await join([span({ conv: 'conv-follow', runId: 'follow-last' })])
    expect(await written('follow-last')).toEqual({ project: 'B-MINE', basis: 'session-fallback' })
  })
})
