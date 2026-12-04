// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { copilotEngagement } from '../../../server/usage/copilot-engagement'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''

const WINDOW = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }

async function ledgerRow(opts: {
  day: string
  record?: unknown
  raw?: unknown
  status?: string
  category?: string
  computedAt?: Date
}): Promise<void> {
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId,
    provider: 'github',
    enterpriseRef: 'ent-demo',
    licenseOrg: 'org-demo',
    periodDate: opts.day,
    category: opts.category ?? 'copilot_interactive',
    scope: 'teammate',
    regionId,
    orgUnitId,
    actualQty: '100',
    actualUnitType: 'ai-credits',
    actualUsd: '1.00',
    otelAttributedUsd: '0',
    deltaUsd: '0',
    spendClass: 'indicative',
    indicativeReason: 'copilot-pre-billing',
    disposition: 'untagged',
    status: opts.status ?? 'proposed',
    raw:
      opts.raw !== undefined
        ? opts.raw
        : { login: 'octocat', periodDate: opts.day, credits: 100, record: opts.record },
    computedAt: opts.computedAt ?? new Date('2026-06-25T00:00:00.000Z'),
  })
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'eng', displayName: 'ENG' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'eng', code: 'eng-bu', displayName: 'ENG', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-eng', email: 'eng@x.test', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
})

describe('copilotEngagement — T7', () => {
  it('sums the declared fields over the window and weights model shares by SUMMED interactions across features', async () => {
    await ledgerRow({
      day: '2026-06-10',
      record: {
        user_login: 'octocat',
        ai_credits_used: 100,
        user_initiated_interaction_count: 30,
        loc_added_sum: 120,
        loc_deleted_sum: 10,
        loc_suggested_to_add_sum: 200,
        loc_suggested_to_delete_sum: 20,
        code_generation_activity_count: 12,
        code_acceptance_activity_count: 8,
        totals_by_model_feature: [
          { model: 'gpt-5', feature: 'chat', user_initiated_interaction_count: 7 },
          { model: 'gpt-5', feature: 'agent', user_initiated_interaction_count: 3 },
          { model: 'claude-sonnet-4-5', feature: 'chat', user_initiated_interaction_count: 10 },
        ],
      },
    })
    await ledgerRow({
      day: '2026-06-11',
      record: {
        user_login: 'octocat',
        ai_credits_used: 50,
        user_initiated_interaction_count: 10,
        loc_added_sum: 30,
        loc_suggested_to_add_sum: 50,
        code_generation_activity_count: 3,
        code_acceptance_activity_count: 2,
        totals_by_model_feature: [
          { model: 'gpt-5', feature: 'chat', user_initiated_interaction_count: 20 },
        ],
      },
    })

    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out).not.toBeNull()
    expect(out.interactions).toBe(40)
    expect(out.locKept).toBe(150)
    expect(out.locSuggested).toBe(250)
    expect(out.locDeleted).toBe(10)
    expect(out.locSuggestedToDelete).toBe(20)
    expect(out.keptPct).toBe(60)
    expect(out.generationActivity).toBe(15)
    expect(out.acceptanceActivity).toBe(10)
    expect(out.models).toEqual([
      { model: 'gpt-5', sharePct: 75 },
      { model: 'claude-sonnet-4-5', sharePct: 25 },
    ])
  })

  it('uses EFFECTIVE rows only: a superseded day contributes nothing; its replacement counts once', async () => {
    await ledgerRow({
      day: '2026-06-12',
      status: 'superseded',
      computedAt: new Date('2026-06-13T00:00:00.000Z'),
      record: { user_initiated_interaction_count: 9999, loc_added_sum: 9999, loc_suggested_to_add_sum: 9999 },
    })
    await ledgerRow({
      day: '2026-06-12',
      status: 'applied',
      computedAt: new Date('2026-06-14T00:00:00.000Z'),
      record: { user_initiated_interaction_count: 5, loc_added_sum: 40, loc_suggested_to_add_sum: 80 },
    })
    await ledgerRow({
      day: '2026-06-13',
      status: 'rejected',
      record: { user_initiated_interaction_count: 1111 },
    })

    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.interactions).toBe(5)
    expect(out.locKept).toBe(40)
    expect(out.locSuggested).toBe(80)
    expect(out.keptPct).toBe(50)
  })

  it('renders missing fields ABSENT (null), never zero', async () => {
    await ledgerRow({
      day: '2026-06-15',
      record: { user_login: 'octocat', user_initiated_interaction_count: 4 },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.interactions).toBe(4)
    expect(out.locKept).toBeNull()
    expect(out.locSuggested).toBeNull()
    expect(out.locDeleted).toBeNull()
    expect(out.locSuggestedToDelete).toBeNull()
    expect(out.keptPct).toBeNull()
    expect(out.generationActivity).toBeNull()
    expect(out.acceptanceActivity).toBeNull()
    expect(out.models).toBeNull()
    expect(out.languages).toBeNull()
  })

  it('language ladder rung 1: weights by the per-entry measure on totals_by_language_model when the wire sends it', async () => {
    await ledgerRow({
      day: '2026-06-16',
      record: {
        totals_by_language_model: [
          { language: 'typescript', model: 'gpt-5', user_initiated_interaction_count: 30 },
          { language: 'python', model: 'gpt-5', user_initiated_interaction_count: 10 },
        ],
        totals_by_language_feature: [
          { language: 'go', feature: 'chat', user_initiated_interaction_count: 999 },
        ],
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.languages).toEqual([
      { language: 'typescript', sharePct: 75 },
      { language: 'python', sharePct: 25 },
    ])
  })

  it('the REAL wire shape yields a mix: language entries carry code_generation_activity_count, never user_initiated_interaction_count', async () => {
    await ledgerRow({
      day: '2026-06-18',
      record: {
        totals_by_language_model: [
          { language: 'typescript', model: 'gpt-5', code_generation_activity_count: 30 },
          { language: 'python', model: 'gpt-5', code_generation_activity_count: 10 },
        ],
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.languages).toEqual([
      { language: 'typescript', sharePct: 75 },
      { language: 'python', sharePct: 25 },
    ])
  })

  it('harness mix splits CLI vs App by requests, and flags IDE activity as excluded', async () => {
    await ledgerRow({
      day: '2026-06-20',
      record: {
        totals_by_cli: { session_count: 99, request_count: 30 },
        totals_by_copilot_app: { session_count: 99, request_count: 10 },
        totals_by_ide: [{ ide: 'vscode', user_initiated_interaction_count: 999 }],
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.harnesses).toEqual([
      { harness: 'Copilot CLI', sharePct: 75 },
      { harness: 'Copilot App', sharePct: 25 },
    ])
    expect(out.ideActivityExcluded).toBe(true)
  })

  it('a window with no Copilot App use yields a CLI-only mix and no IDE note', async () => {
    await ledgerRow({
      day: '2026-06-21',
      record: { totals_by_cli: { request_count: 4 } },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.harnesses).toEqual([{ harness: 'Copilot CLI', sharePct: 100 }])
    expect(out.ideActivityExcluded).toBe(false)
  })

  it('harness mix is ABSENT, never zeroed, when neither subtree reports requests', async () => {
    await ledgerRow({
      day: '2026-06-22',
      record: { totals_by_cli: { session_count: 3, token_usage: { prompt_tokens_sum: 10 } } },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.harnesses).toBeNull()
  })

  it('a harness that was USED but reported no count suppresses the mix, never shows its sibling at 100%', async () => {
    await ledgerRow({
      day: '2026-06-23',
      record: {
        totals_by_cli: { request_count: 30 },
        totals_by_copilot_app: { session_count: 4 },
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.harnesses).toBeNull()
  })

  it('a negative count cannot push a surviving share past 100%', async () => {
    await ledgerRow({
      day: '2026-06-24',
      record: {
        totals_by_language_model: [
          { language: 'typescript', model: 'gpt-5', code_generation_activity_count: 10 },
          { language: 'python', model: 'gpt-5', code_generation_activity_count: -5 },
        ],
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.languages).toEqual([{ language: 'typescript', sharePct: 100 }])
  })

  it('never mixes the two measures into one denominator when only SOME entries carry the preferred one', async () => {
    await ledgerRow({
      day: '2026-06-19',
      record: {
        totals_by_language_model: [
          { language: 'typescript', model: 'gpt-5', user_initiated_interaction_count: 30 },
          { language: 'python', model: 'gpt-5', code_generation_activity_count: 900 },
        ],
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.languages).toEqual([{ language: 'typescript', sharePct: 100 }])
  })

  it('language ladder rung 2: falls back to totals_by_language_feature when the language×model entries carry no measure', async () => {
    await ledgerRow({
      day: '2026-06-17',
      record: {
        totals_by_language_model: [
          { language: 'typescript', model: 'gpt-5' },
          { language: 'python', model: 'gpt-5' },
        ],
        totals_by_language_feature: [
          { language: 'typescript', feature: 'chat', user_initiated_interaction_count: 6 },
          { language: 'typescript', feature: 'agent', user_initiated_interaction_count: 2 },
          { language: 'python', feature: 'chat', user_initiated_interaction_count: 2 },
        ],
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.languages).toEqual([
      { language: 'typescript', sharePct: 80 },
      { language: 'python', sharePct: 20 },
    ])
  })

  it('language ladder rung 3: NO measure anywhere → the mix is ABSENT, never equal-split', async () => {
    await ledgerRow({
      day: '2026-06-18',
      record: {
        user_initiated_interaction_count: 12,
        totals_by_language_model: [
          { language: 'typescript', model: 'gpt-5' },
          { language: 'python', model: 'gpt-5' },
        ],
        totals_by_language_feature: [{ language: 'typescript', feature: 'chat' }],
      },
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.languages).toBeNull()
    expect(out.interactions).toBe(12)
  })

  it('ignores PAT-mode envelopes (items, no record) and tolerates array-wrapped raw', async () => {
    await ledgerRow({
      day: '2026-06-19',
      raw: { login: 'octocat', licenseOrg: 'org-demo', periodDate: '2026-06-19', category: 'copilot_interactive', items: [{ sku: 'x' }] },
    })
    await ledgerRow({
      day: '2026-06-20',
      raw: [
        { login: 'octocat', periodDate: '2026-06-20', credits: 10, record: { user_initiated_interaction_count: 3 } },
        { login: 'octocat-alt', periodDate: '2026-06-20', credits: 5, record: { user_initiated_interaction_count: 2 } },
      ],
    })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.interactions).toBe(5)
    expect(out.locKept).toBeNull()
  })

  it('bounds the window on BOTH sides and returns null (empty state) when no effective rows are in it', async () => {
    await ledgerRow({
      day: '2026-05-31',
      record: { user_initiated_interaction_count: 100 },
    })
    await ledgerRow({
      day: '2026-07-01',
      record: { user_initiated_interaction_count: 200 },
    })
    expect(await copilotEngagement(t.db, teammateId, WINDOW)).toBeNull()

    await ledgerRow({ day: '2026-06-01', record: { user_initiated_interaction_count: 7 } })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(out.interactions).toBe(7)
  })

  it('T9 (module half): the Copilot vocabulary carries NO session count — no fake symmetry', async () => {
    await ledgerRow({ day: '2026-06-21', record: { user_initiated_interaction_count: 1 } })
    const out = (await copilotEngagement(t.db, teammateId, WINDOW))!
    expect(Object.keys(out)).not.toContain('sessions')
    expect(Object.keys(out)).toEqual([
      'interactions',
      'locKept',
      'locSuggested',
      'locDeleted',
      'locSuggestedToDelete',
      'keptPct',
      'generationActivity',
      'acceptanceActivity',
      'languages',
      'models',
      'harnesses',
      'ideActivityExcluded',
    ])
  })
})
