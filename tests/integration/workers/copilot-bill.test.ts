// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { randomUUID, generateKeyPairSync } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { runCopilotBillWriter } from '../../../server/workers/copilot-bill'
import { GithubCopilotClient, type GithubSeat, type SeatsPullDiagnostics } from '../../../server/reconciliation/adapters/github-client'
import { GithubAppAuth } from '../../../server/reconciliation/adapters/github-app-auth'
import type { ResolvedCredential } from '../../../server/reconciliation/credentials'
import { resilientFetch } from '../../../server/utils/resilient-fetch'

vi.mock('../../../server/utils/resilient-fetch', () => ({ resilientFetch: vi.fn() }))
const sourceLock = vi.hoisted(() => ({ heldByAnother: false }))
vi.mock('../../../server/workers/dispatch-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/workers/dispatch-lock')>()
  return {
    ...actual,
    acquireWorkerDispatchLock: (async (...args: Parameters<typeof actual.acquireWorkerDispatchLock>) =>
      sourceLock.heldByAnother
        ? { acquired: false, release: async () => undefined }
        : actual.acquireWorkerDispatchLock(...args)) as typeof actual.acquireWorkerDispatchLock,
  }
})
const mockFetch = resilientFetch as unknown as ReturnType<typeof vi.fn>

let t: TestDb
let regionId = ''
let orgUnitId = ''
const ENT = 'test-ent'
const NOW = new Date('2026-06-29T09:00:00.000Z')
const MONTH_START = '2026-06-01'

const PAT_CRED: ResolvedCredential = { secretName: 'test-secret', value: 'unused-pat', level: 'enterprise', kind: 'github-pat' }

function seat(login: string, org: string): GithubSeat {
  return { assignee: { login }, organization: { login: org } } as GithubSeat
}
function stubClient(
  seats: GithubSeat[],
  diag?: Partial<Pick<SeatsPullDiagnostics, 'pagesCapped' | 'shortPageBreak' | 'rosterIncomplete'>>,
) {
  return {
    listSeatsWithDiagnostics: async () => ({
      seats,
      pagesCapped: diag?.pagesCapped ?? false,
      shortPageBreak: diag?.shortPageBreak ?? true,
      rosterIncomplete: diag?.rosterIncomplete ?? false,
    }),
  }
}

function jsonRes(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}

async function mkTeammate(): Promise<string> {
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-cb-${randomUUID().slice(0, 8)}`,
      email: `cb.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId,
    })
    .returning({ id: schema.teammate.id })
  return tm!.id
}

async function mapLogin(login: string, teammateId: string): Promise<void> {
  await t.client`
    INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug, source)
    VALUES (${teammateId}::uuid, 'github', ${login}, 'username', ${login}, ${ENT}, 'directory-sync')`
}

async function mkProviderOrg(org: string): Promise<void> {
  await t.client`
    INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode, billing, provider_enterprise_id)
    SELECT 'github', ${org}, ${org}, 'reconciled', 'tracked', pe.id
    FROM provider_enterprise pe WHERE pe.provider = 'github' AND pe.external_id = ${ENT}
    ON CONFLICT (provider, (lower(external_org_id))) DO UPDATE SET provider_enterprise_id = EXCLUDED.provider_enterprise_id`
}

interface Row {
  date: string
  source: string
  category: string | null
  cost_usd: string
  chargeback_exempt: boolean
  input_tokens: string
}
async function copilotRows(teammateId: string): Promise<Row[]> {
  return t.client<Row[]>`
    SELECT date::text AS date, source, category, cost_usd::text AS cost_usd, chargeback_exempt, input_tokens::text AS input_tokens
    FROM actual_spend WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-cli' ORDER BY source`
}

async function seedStaleCopilotRow(teammateId: string, source: string, costUsd: number, date = MONTH_START): Promise<void> {
  await t.client`
    INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, category, chargeback_exempt, pulled_at)
    VALUES (${teammateId}::uuid, ${date}::date, 'copilot-cli', 0, 0, ${costUsd}, ${source}, 'seat-license', false, now() - interval '1 hour')`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'cb', displayName: 'CB' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'cb', code: 'cb-co', displayName: 'CoU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, credential_secret_name)
    VALUES ('github', ${ENT}, 'Test Ent', 'reconciled', 'test-ent-secret')
    ON CONFLICT (provider, (lower(external_id))) DO NOTHING`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM actual_spend WHERE tool = 'copilot-cli'`
  await t.client`DELETE FROM teammate_identity_map WHERE system = 'github'`
  mockFetch.mockReset()
})

describe('runCopilotBillWriter (flat-seat showback; overage removed)', () => {
  it('writes a whole-month flat seat (day-29 run → dated the 1st, full price) and NO overage row', async () => {
    await mkProviderOrg('acme')
    const tm = await mkTeammate()
    await mapLogin('dev', tm)
    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('dev', 'acme')]),
    })
    expect(res).toMatchObject({ seatsResolved: 1, flatRowsWritten: 1, overageRowsWritten: 0, seatsCarriedUnmapped: 0, prunedRows: 0 })

    const rows = await copilotRows(tm)
    expect(rows).toHaveLength(1)
    const seatRow = rows[0]!
    expect(seatRow.source).toBe('copilot-seat:acme')
    expect(seatRow.date).toBe(MONTH_START)
    expect(Number(seatRow.cost_usd)).toBe(39)
    expect(seatRow.category).toBe('seat-license')
  })

  it('never writes a source=copilot-overage row (WRONG model #1 removed)', async () => {
    await mkProviderOrg('acme')
    const tm = await mkTeammate()
    await mapLogin('dev', tm)
    await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('dev', 'acme')]),
    })
    const rows = await copilotRows(tm)
    expect(rows.map((r) => r.source)).not.toContain('copilot-overage')
  })

  it('sets chargeback_exempt from the license-org (NFR/demo heuristic) for showback', async () => {
    await mkProviderOrg('partner-demo')
    const tm = await mkTeammate()
    await mapLogin('dev', tm)
    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('dev', 'partner-demo')]),
    })
    expect(res.flatRowsWritten).toBe(1)
    const [row] = await copilotRows(tm)
    expect(row!.chargeback_exempt).toBe(true)
    expect(row!.source).toBe('copilot-seat:partner-demo')
  })

  it('NULL flat price → no flat row', async () => {
    await mkProviderOrg('acme')
    const tm = await mkTeammate()
    await mapLogin('dev', tm)
    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: null,
      clientOverride: stubClient([seat('dev', 'acme')]),
    })
    expect(res).toMatchObject({ flatRowsWritten: 0, overageRowsWritten: 0 })
    expect(await copilotRows(tm)).toHaveLength(0)
  })

  it('multi-org user: one flat row PER SEAT (D1)', async () => {
    await mkProviderOrg('acme')
    await mkProviderOrg('partner-demo')
    const tm = await mkTeammate()
    await mapLogin('dev', tm)
    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('dev', 'acme'), seat('dev', 'partner-demo')]),
    })
    expect(res).toMatchObject({ seatsResolved: 2, flatRowsWritten: 2, overageRowsWritten: 0 })

    const rows = await copilotRows(tm)
    expect(rows.map((r) => r.source).sort()).toEqual(['copilot-seat:acme', 'copilot-seat:partner-demo'])
    expect(rows.find((r) => r.source === 'copilot-seat:partner-demo')!.chargeback_exempt).toBe(true)
    expect(rows.find((r) => r.source === 'copilot-seat:acme')!.chargeback_exempt).toBe(false)
  })

  it('counts an unmapped seat as carried (not dropped, not written)', async () => {
    await mkProviderOrg('acme')
    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('nobody', 'acme')]),
    })
    expect(res).toMatchObject({ seatsTotal: 1, seatsResolved: 0, seatsCarriedUnmapped: 1, flatRowsWritten: 0 })
  })

  it('is idempotent: a second run UPSERTS the same row (no duplicate)', async () => {
    await mkProviderOrg('acme')
    const tm = await mkTeammate()
    await mapLogin('dev', tm)
    const cfg = {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('dev', 'acme')]),
    }
    const first = await runCopilotBillWriter(t.db, cfg)
    const version = async () => {
      const [r] = await t.client<{ v: string }[]>`
        SELECT ctid::text || ':' || xmin::text || ':' || pulled_at::text AS v
          FROM actual_spend WHERE teammate_id = ${tm}::uuid AND tool = 'copilot-cli'`
      return r!.v
    }
    const before = await version()
    const res = await runCopilotBillWriter(t.db, cfg)
    const rows = await copilotRows(tm)
    expect(rows).toHaveLength(1)
    expect(Number(rows[0]!.cost_usd)).toBe(39)
    expect(res.prunedRows).toBe(0)
    expect(first).toMatchObject({ flatRowsWritten: 1, flatRowsChanged: 1 })
    expect(res).toMatchObject({ flatRowsWritten: 1, flatRowsChanged: 0 })
    expect(await version()).toBe(before)
  })

  it('a changed seat price IS written', async () => {
    await mkProviderOrg('acme')
    const tm = await mkTeammate()
    await mapLogin('dev', tm)
    const cfg = {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('dev', 'acme')]),
    }
    await runCopilotBillWriter(t.db, cfg)
    const res = await runCopilotBillWriter(t.db, { ...cfg, flatSeatPriceUsd: 41 })
    expect(res).toMatchObject({ flatRowsWritten: 1, flatRowsChanged: 1 })
    expect(Number((await copilotRows(tm))[0]!.cost_usd)).toBe(41)
  })
})

describe('runCopilotBillWriter — S9 seat convergence (rebind / removal / org-move converge to ONE row)', () => {

  it('(a) REBIND: a stale row under the OLD teammate is pruned; the login now resolves to the NEW teammate', async () => {
    await mkProviderOrg('acme')
    const tmA = await mkTeammate()
    const tmB = await mkTeammate()
    await seedStaleCopilotRow(tmA, 'copilot-seat:acme', 39)
    await mapLogin('shared-login-a', tmB)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('shared-login-a', 'acme')]),
    })

    expect(await copilotRows(tmA)).toHaveLength(0)
    const bRows = await copilotRows(tmB)
    expect(bRows).toHaveLength(1)
    expect(bRows[0]!.source).toBe('copilot-seat:acme')
    expect(res.prunedRows).toBe(1)
  })

  it('(b) SEAT REMOVAL: one seat gone while another remains — only the removed seat\'s row is deleted', async () => {
    await mkProviderOrg('acme')
    const tmKeep = await mkTeammate()
    const tmGone = await mkTeammate()
    await mapLogin('keeper', tmKeep)
    await seedStaleCopilotRow(tmGone, 'copilot-seat:acme', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('keeper', 'acme')]),
    })
    expect(await copilotRows(tmKeep)).toHaveLength(1)
    expect(await copilotRows(tmGone)).toHaveLength(0)
    expect(res.prunedRows).toBe(1)
  })

  it('(b2) CONTENDED: while another run holds the source, this run does not prune (it could delete what that run just confirmed)', async () => {
    await mkProviderOrg('acme')
    const tmKeep = await mkTeammate()
    const tmGone = await mkTeammate()
    await mapLogin('keeper', tmKeep)
    const run = () =>
      runCopilotBillWriter(t.db, {
        enterpriseSlug: ENT,
        credential: PAT_CRED,
        now: NOW,
        flatSeatPriceUsd: 39,
        clientOverride: stubClient([seat('keeper', 'acme')]),
      })
    await run()
    const keeperWrittenAt = async () =>
      (
        await t.client<{ at: string }[]>`
          SELECT max(pulled_at)::text AS at FROM actual_spend
           WHERE teammate_id = ${tmKeep}::uuid AND source = 'copilot-seat:acme'`
      )[0]!.at
    const before = await keeperWrittenAt()
    await seedStaleCopilotRow(tmGone, 'copilot-seat:acme', 39)
    sourceLock.heldByAnother = true
    try {
      const res = await run()
      expect(await keeperWrittenAt()).not.toBe(before)
      expect(await copilotRows(tmGone)).toHaveLength(1)
      expect(res).toMatchObject({ prunedRows: 0, pruneDeferred: true })
    } finally {
      sourceLock.heldByAnother = false
    }
  })

  it('(c) ORG MOVE: a seat moving org A → org B leaves one row (B), not two', async () => {
    await mkProviderOrg('org-a')
    await mkProviderOrg('org-b')
    const tm = await mkTeammate()
    await mapLogin('mover', tm)
    await seedStaleCopilotRow(tm, 'copilot-seat:org-a', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('mover', 'org-b')]),
    })
    const rows = await copilotRows(tm)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.source).toBe('copilot-seat:org-b')
    expect(res.prunedRows).toBe(1)
  })

  it('(d) PRUNE GUARD: roster resolves 0 of N (N > 0) seats — nothing deleted (the ratio guard, not the N=0 guard)', async () => {
    await mkProviderOrg('acme')
    const tm = await mkTeammate()
    await seedStaleCopilotRow(tm, 'copilot-seat:acme', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('nobody1', 'acme'), seat('nobody2', 'acme'), seat('nobody3', 'acme')]),
    })
    expect(res).toMatchObject({ seatsTotal: 3, seatsResolved: 0, seatsCarriedUnmapped: 3, prunedRows: 0 })
    expect(await copilotRows(tm)).toHaveLength(1)
  })

  it('(d2) PRUNE GUARD: a page-CAPPED pull deletes nothing, even though the other three preconditions hold', async () => {
    await mkProviderOrg('acme')
    const tmKeep = await mkTeammate()
    const tmBeyondCap = await mkTeammate()
    await mapLogin('keeper-d2', tmKeep)
    await seedStaleCopilotRow(tmBeyondCap, 'copilot-seat:acme', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('keeper-d2', 'acme')], { pagesCapped: true }),
    })

    expect(res).toMatchObject({ seatsTotal: 1, seatsCarriedUnmapped: 0, seatPagesCapped: true, prunedRows: 0 })
    expect(await copilotRows(tmBeyondCap)).toHaveLength(1)
  })

  it('(e) EMPTY ROSTER, N=0: listSeats() parses to [] via the schema default (a shape change, not a hand-made empty array) — prior + this month rows all survive', async () => {
    await mkProviderOrg('acme')
    const tm = await mkTeammate()
    await seedStaleCopilotRow(tm, 'copilot-seat:acme', 39, MONTH_START)
    await seedStaleCopilotRow(tm, 'copilot-seat:acme', 39, '2026-05-01')
    expect(await copilotRows(tm)).toHaveLength(2)

    mockFetch.mockResolvedValue(jsonRes(200, { total_seats: 0 }))

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
    })

    expect(res).toMatchObject({ seatsTotal: 0, prunedRows: 0 })
    expect(await copilotRows(tm)).toHaveLength(2)
  })

  it('(e2) PRUNE GUARD: a roster flagged incomplete deletes nothing, though every other precondition holds', async () => {
    await mkProviderOrg('acme')
    const tmKeep = await mkTeammate()
    const tmOnLostPage = await mkTeammate()
    await mapLogin('keeper-e2', tmKeep)
    await seedStaleCopilotRow(tmOnLostPage, 'copilot-seat:acme', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: stubClient([seat('keeper-e2', 'acme')], { rosterIncomplete: true }),
    })

    expect(res).toMatchObject({
      seatsTotal: 1,
      seatsCarriedUnmapped: 0,
      seatPagesCapped: false,
      seatOrgsUnavailable: 0,
      seatRosterIncomplete: true,
      prunedRows: 0,
    })
    expect(await copilotRows(tmOnLostPage)).toHaveLength(1)
  })

  it('(e3) PRUNE GUARD: the API reporting more total_seats than we collected blocks the prune', async () => {
    await mkProviderOrg('acme')
    const tmKeep = await mkTeammate()
    const tmMissing = await mkTeammate()
    await mapLogin('keeper-e3', tmKeep)
    await seedStaleCopilotRow(tmMissing, 'copilot-seat:acme', 39)

    mockFetch.mockResolvedValue(jsonRes(200, { total_seats: 50, seats: [seat('keeper-e3', 'acme')] }))

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
    })

    expect(res).toMatchObject({ seatsTotal: 1, seatRosterIncomplete: true, prunedRows: 0 })
    expect(await copilotRows(tmMissing)).toHaveLength(1)
  })

  it('(e4) CONVERGES: a complete pull whose total_seats matches still prunes — the flag is a guard, not a block', async () => {
    await mkProviderOrg('acme')
    const tmKeep = await mkTeammate()
    const tmGone = await mkTeammate()
    await mapLogin('keeper-e4', tmKeep)
    await seedStaleCopilotRow(tmGone, 'copilot-seat:acme', 39)

    mockFetch.mockResolvedValue(jsonRes(200, { total_seats: 1, seats: [seat('keeper-e4', 'acme')] }))

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: PAT_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
    })

    expect(res).toMatchObject({ seatRosterIncomplete: false })
    expect(res.prunedRows).toBeGreaterThan(0)
    expect(await copilotRows(tmGone)).toHaveLength(0)
  })

  it('(f) a run whose runStarted DB-clock read fails throws and deletes nothing, even when the prune would otherwise fire', async () => {
    await mkProviderOrg('acme')
    const tmKeep = await mkTeammate()
    const tmGone = await mkTeammate()
    await mapLogin('keeper-f', tmKeep)
    await seedStaleCopilotRow(tmGone, 'copilot-seat:acme', 39)

    let calls = 0
    const brokenClockDb = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return (...args: unknown[]) => {
            calls += 1
            if (calls === 1) return Promise.resolve([])
            return (target.execute as (...a: unknown[]) => unknown)(...args)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    await expect(
      runCopilotBillWriter(brokenClockDb as typeof t.db, {
        enterpriseSlug: ENT,
        credential: PAT_CRED,
        now: NOW,
        flatSeatPriceUsd: 39,
        clientOverride: stubClient([seat('keeper-f', 'acme')]),
      }),
    ).rejects.toThrow(/DB clock/)

    expect(await copilotRows(tmGone)).toHaveLength(1)
    expect(await copilotRows(tmKeep)).toHaveLength(0)
  })
})

describe('runCopilotBillWriter — App mode (UF-19: seats come from the PER-ORG endpoint)', () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })
  const APP_KEY_B64 = Buffer.from(privateKey).toString('base64')
  const APP_CRED: ResolvedCredential = { secretName: 'app-secret', value: APP_KEY_B64, level: 'enterprise', kind: 'github-app', appId: '424242' }
  const INSTALL_TOKEN = 'ghs_INSTALLATION_TOKEN_DO_NOT_LEAK'
  const APP_ENT = 'test-ent-app'

  async function mkAppOrg(org: string): Promise<void> {
    await t.client`
      INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode, billing, provider_enterprise_id)
      SELECT 'github', ${org}, ${org}, 'reconciled', 'tracked', pe.id
      FROM provider_enterprise pe WHERE pe.provider = 'github' AND pe.external_id = ${APP_ENT}
      ON CONFLICT (provider, (lower(external_org_id))) DO UPDATE SET provider_enterprise_id = EXCLUDED.provider_enterprise_id`
  }
  async function mapAppLogin(login: string, teammateId: string): Promise<void> {
    await t.client`
      INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug, source)
      VALUES (${teammateId}::uuid, 'github', ${login}, 'username', ${login}, ${APP_ENT}, 'directory-sync')`
  }

  beforeAll(async () => {
    await t.client`
      INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, credential_secret_name)
      VALUES ('github', ${APP_ENT}, 'Test Ent (App)', 'reconciled', 'app-secret')
      ON CONFLICT (provider, (lower(external_id))) DO NOTHING`
  })

  beforeEach(async () => {
    await t.client`
      DELETE FROM provider_org po USING provider_enterprise pe
      WHERE po.provider_enterprise_id = pe.id AND pe.provider = 'github' AND pe.external_id = ${APP_ENT}`
  })

  function appStubClient(byOrg: Record<string, { logins: string[]; installed?: boolean; pagesCapped?: boolean; rosterIncomplete?: boolean; reportedEmpty?: boolean; throws?: boolean }>) {
    return {
      listSeatsWithDiagnostics: async () => {
        throw new Error('the enterprise seats endpoint must not be called in App mode')
      },
      listOrgCopilotSeatsWithDiagnostics: async (org: string) => {
        const spec = byOrg[org] ?? { logins: [] }
        if (spec.throws) throw new Error(`org seat pull failed for ${org}`)
        return {
          seats: spec.logins.map((login) => ({ login, org })),
          installed: spec.installed ?? true,
          pagesCapped: spec.pagesCapped ?? false,
          shortPageBreak: true,
          rosterIncomplete: spec.rosterIncomplete ?? false,
          reportedEmpty: spec.reportedEmpty,
        }
      },
    }
  }

  it('populates flat-seat showback from /orgs/{org}/copilot/billing/seats — the enterprise endpoint 401s and is never used', async () => {
    await mkAppOrg('acme')
    const tm = await mkTeammate()
    await mapAppLogin('appdev', tm)

    const withAppSpy = vi.spyOn(GithubCopilotClient, 'withApp')
    const withPatSpy = vi.spyOn(GithubCopilotClient, 'withPat')

    const seen: { url: string; headers: Record<string, string> }[] = []
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers as Record<string, string>) ?? {}
      seen.push({ url, headers })
      if (url.includes('/access_tokens')) {
        return jsonRes(201, { token: INSTALL_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() })
      }
      if (url.includes('/orgs/acme/installation')) return jsonRes(200, { id: 88, suspended_at: null })
      if (url.includes('/orgs/acme/copilot/billing/seats')) {
        return jsonRes(200, { seats: [{ assignee: { login: 'appdev' } }] })
      }
      if (url.includes(`/enterprises/${APP_ENT}/copilot/billing/seats`)) return jsonRes(401, {})
      if (url.includes(`/enterprises/${APP_ENT}/installation`)) return jsonRes(200, { id: 77, suspended_at: null })
      throw new Error(`no canned route for ${url}`)
    })

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
    })

    expect(res).toMatchObject({ seatsTotal: 1, seatsResolved: 1, flatRowsWritten: 1, seatOrgsUnavailable: 0 })
    const rows = await copilotRows(tm)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.source).toBe('copilot-seat:acme')

    expect(seen.some((s) => s.url.includes(`/enterprises/${APP_ENT}/copilot/billing/seats`))).toBe(false)
    expect(seen.some((s) => s.url.includes('/orgs/acme/copilot/billing/seats'))).toBe(true)

    expect(withAppSpy).toHaveBeenCalledTimes(1)
    expect(withAppSpy.mock.calls[0]?.[0]).toBe(APP_ENT)
    expect(withAppSpy.mock.calls[0]?.[1]).toBeInstanceOf(GithubAppAuth)
    expect(withPatSpy).not.toHaveBeenCalled()

    for (const s of seen) {
      const headerBlob = JSON.stringify(s.headers)
      expect(headerBlob).not.toContain(APP_KEY_B64)
      expect(headerBlob).not.toContain(privateKey)
    }

    withAppSpy.mockRestore()
    withPatSpy.mockRestore()
  })

  it('reads EVERY onboarded license org, and labels each seat with the org it was read from', async () => {
    await mkAppOrg('org-a')
    await mkAppOrg('org-b')
    const tmA = await mkTeammate()
    const tmB = await mkTeammate()
    await mapAppLogin('dev-a', tmA)
    await mapAppLogin('dev-b', tmB)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: appStubClient({ 'org-a': { logins: ['dev-a'] }, 'org-b': { logins: ['dev-b'] } }),
    })

    expect(res).toMatchObject({ seatsTotal: 2, seatsResolved: 2, flatRowsWritten: 2, seatOrgsUnavailable: 0 })
    expect((await copilotRows(tmA))[0]!.source).toBe('copilot-seat:org-a')
    expect((await copilotRows(tmB))[0]!.source).toBe('copilot-seat:org-b')
  })

  it('no license org onboarded → zero seats, no throw, and the prune never fires', async () => {
    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: appStubClient({}),
    })
    expect(res).toMatchObject({ seatsTotal: 0, flatRowsWritten: 0, prunedRows: 0, seatOrgsUnavailable: 0 })
  })

  it('PRUNE GUARD: an org the App is not installed on blocks the prune — its rows are UNKNOWN, not gone', async () => {
    await mkAppOrg('org-live')
    await mkAppOrg('org-dark')
    const tmLive = await mkTeammate()
    const tmDark = await mkTeammate()
    await mapAppLogin('dev-live', tmLive)
    await seedStaleCopilotRow(tmDark, 'copilot-seat:org-dark', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: appStubClient({
        'org-live': { logins: ['dev-live'] },
        'org-dark': { logins: [], installed: false },
      }),
    })

    expect(res).toMatchObject({ seatsTotal: 1, seatsCarriedUnmapped: 0, seatOrgsUnavailable: 1, prunedRows: 0 })
    expect(await copilotRows(tmDark)).toHaveLength(1)
    expect(await copilotRows(tmLive)).toHaveLength(1)
  })

  it('PRUNE GUARD: an org whose seat pull THROWS is isolated (other orgs still bill) and still blocks the prune', async () => {
    await mkAppOrg('org-live')
    await mkAppOrg('org-broken')
    const tmLive = await mkTeammate()
    const tmBroken = await mkTeammate()
    await mapAppLogin('dev-live-2', tmLive)
    await seedStaleCopilotRow(tmBroken, 'copilot-seat:org-broken', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: appStubClient({
        'org-live': { logins: ['dev-live-2'] },
        'org-broken': { logins: [], throws: true },
      }),
    })

    expect(res).toMatchObject({ seatsResolved: 1, flatRowsWritten: 1, seatOrgsUnavailable: 1, prunedRows: 0 })
    expect(await copilotRows(tmBroken)).toHaveLength(1)
  })

  it('a per-org pagination cap propagates to seatPagesCapped and blocks the prune', async () => {
    await mkAppOrg('org-big')
    const tmKeep = await mkTeammate()
    const tmBeyond = await mkTeammate()
    await mapAppLogin('dev-big', tmKeep)
    await seedStaleCopilotRow(tmBeyond, 'copilot-seat:org-big', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: appStubClient({ 'org-big': { logins: ['dev-big'], pagesCapped: true } }),
    })

    expect(res).toMatchObject({ seatPagesCapped: true, seatOrgsUnavailable: 0, prunedRows: 0 })
    expect(await copilotRows(tmBeyond)).toHaveLength(1)
  })

  it('CONVERGES when every onboarded org IS readable — the guard is a guard, not a permanent block', async () => {
    await mkAppOrg('org-live')
    await mkAppOrg('org-quiet')
    const tmKeep = await mkTeammate()
    const tmGone = await mkTeammate()
    await mapAppLogin('dev-keep', tmKeep)
    await seedStaleCopilotRow(tmGone, 'copilot-seat:org-quiet', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: appStubClient({ 'org-live': { logins: ['dev-keep'] }, 'org-quiet': { logins: [], reportedEmpty: true } }),
    })

    expect(res).toMatchObject({ seatsTotal: 1, seatOrgsUnavailable: 0, prunedRows: 1 })
    expect(await copilotRows(tmGone)).toHaveLength(0)
    expect(await copilotRows(tmKeep)).toHaveLength(1)
  })

  it('PRUNE GUARD: an org returning an empty page that does not confirm total_seats 0 keeps its seat rows (issue 832)', async () => {
    await mkAppOrg('org-live')
    await mkAppOrg('org-quiet')
    const tmKeep = await mkTeammate()
    const tmQuiet = await mkTeammate()
    await mapAppLogin('dev-keep', tmKeep)
    await seedStaleCopilotRow(tmQuiet, 'copilot-seat:org-quiet', 39)

    const res = await runCopilotBillWriter(t.db, {
      enterpriseSlug: APP_ENT,
      credential: APP_CRED,
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: appStubClient({ 'org-live': { logins: ['dev-keep'] }, 'org-quiet': { logins: [] } }),
    })

    expect(res).toMatchObject({ seatsTotal: 1, seatOrgsUnavailable: 0, prunedRows: 0 })
    expect(await copilotRows(tmQuiet)).toHaveLength(1)
    expect(await copilotRows(tmKeep)).toHaveLength(1)
  })
  const rosterLogins = async (): Promise<string[]> =>
    (await t.client<{ github_login: string }[]>`
      SELECT r.github_login FROM copilot_seat_roster r
        JOIN provider_enterprise pe ON pe.id = r.provider_enterprise_id
       WHERE pe.external_id = ${APP_ENT} ORDER BY 1`).map((r) => r.github_login)
  const runApp = (byOrg: Parameters<typeof appStubClient>[0]) =>
    runCopilotBillWriter(t.db, { enterpriseSlug: APP_ENT, credential: APP_CRED, now: NOW, flatSeatPriceUsd: 39, clientOverride: appStubClient(byOrg) })

  it('ROSTER: one org returning an unconfirmed empty page keeps the stored roster; a confirmed zero clears it', async () => {
    await mkAppOrg('org-live')
    await mkAppOrg('org-quiet')
    await runApp({ 'org-live': { logins: ['dev-keep'], reportedEmpty: false }, 'org-quiet': { logins: ['dev-quiet'] } })
    expect(await rosterLogins()).toEqual(['dev-keep', 'dev-quiet'])

    await runApp({ 'org-live': { logins: ['dev-keep'] }, 'org-quiet': { logins: [] } })
    expect(await rosterLogins()).toEqual(['dev-keep', 'dev-quiet'])

    await runApp({ 'org-live': { logins: ['dev-keep'] }, 'org-quiet': { logins: [], reportedEmpty: true } })
    expect(await rosterLogins()).toEqual(['dev-keep'])
  })

  it('ROSTER: a contended source run leaves the roster snapshot to the run that holds the source', async () => {
    await mkAppOrg('org-live')
    await runApp({ 'org-live': { logins: ['dev-one'] } })
    expect(await rosterLogins()).toEqual(['dev-one'])
    sourceLock.heldByAnother = true
    try {
      await runApp({ 'org-live': { logins: ['dev-two'] } })
      expect(await rosterLogins()).toEqual(['dev-one'])
    } finally {
      sourceLock.heldByAnother = false
    }
  })
})
