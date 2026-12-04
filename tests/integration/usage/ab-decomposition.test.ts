// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, seedAbDecompositionPlantings, type KnownOutcomeIds, KO_MAY_WINDOW } from '../helpers/known-outcome-fixture'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as schema from '../../../drizzle/schema'
import { computeAbDecomposition } from '../../../server/usage/ab-decomposition'

let t: TestDb
let ids: KnownOutcomeIds

beforeAll(async () => {
  t = await startTestDb()
  ids = await seedKnownOutcomeCompany(t)
  await seedAbDecompositionPlantings(t, ids)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('§A/§B decomposition — term recovery', () => {
  it('recovers each term at its planted (post-cutover) value and residual is zero', async () => {
    const result = await computeAbDecomposition(t.db, {
      startIso: KO_MAY_WINDOW.startIso,
      endIso: KO_MAY_WINDOW.endIso,
    })

    expect(result.sectionA).toBe('1379.000000')
    expect(result.sectionB).toBe('1341.000000')
    expect(result.delta).toBe('-38.000000')

    expect(result.terms.nonCodeSurfaces).toBe('0.000000')
    expect(result.terms.licenceLanes).toBe('40.000000')
    expect(result.terms.copilotAgentUsage).toBe('0.000000')
    expect(result.diagnostics.codingAgentInSectionAUsd).toBe('12.000000')
    expect(result.diagnostics.codingAgentRawUsd).toBe('12.000000')
    expect(result.diagnostics.nonCodeSurfacesInSectionAUsd).toBe('219.000000')
    expect(result.diagnostics.nonCodeSurfacesRawUsd).toBe('219.000000')
    expect(result.terms.copilotUsageGap).toBe('-25.000000')
    expect(result.terms.quarantine).toBe('0.000000')
    expect(result.terms.floor).toBe('-15.000000')
    expect(result.terms.chargebackExemptUsage).toBe('-50.000000')
    expect(result.terms.populationDifference).toBe('0.000000')
    expect(result.terms.homingLoss).toBe('0.000000')

    expect(result.terms.unreconciledApiLag).toBe('23.000000')
    expect(result.terms.unreconciledApiStale).toBe('-11.000000')

    expect(result.residual).toBe('0.000000')

    expect(result.diagnostics.unhomedChargeUsd).toBe('17.000000')
    expect(result.diagnostics.quarantinedOtelUsd).toBe('103.000000')
  })

  it('cancels exactly when the exempt row has NOT been materialised yet', async () => {
    const before = await computeAbDecomposition(t.db, KO_MAY_WINDOW)

    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ids.dave}::uuid, '2026-05-28'::date, 'claude-code', 9000, 8000, 17, 'anthropic-analytics-api', true)`
    try {
      const after = await computeAbDecomposition(t.db, KO_MAY_WINDOW)

      expect(after.sectionA).toBe(before.sectionA)
      expect(after.sectionB).toBe(before.sectionB)
      expect(after.delta).toBe(before.delta)

      expect(Number(after.terms.chargebackExemptUsage)).toBeCloseTo(
        Number(before.terms.chargebackExemptUsage) - 17,
        6,
      )
      expect(Number(after.terms.unreconciledApiLag)).toBeCloseTo(
        Number(before.terms.unreconciledApiLag) + 17,
        6,
      )

      expect(after.residual).toBe('0.000000')
    } finally {
      await t.client`DELETE FROM actual_spend WHERE teammate_id = ${ids.dave}::uuid AND date = '2026-05-28'::date`
    }
  })

  it('handles §A > §B (healthy direction) with a real negative delta', async () => {
    const result = await computeAbDecomposition(t.db, {
      startIso: '2026-06-01T00:00:00.000Z',
      endIso: '2026-07-01T00:00:00.000Z',
    })

    expect(result.sectionA).toBe('56.000000')
    expect(result.sectionB).toBe('16.000000')
    expect(result.delta).toBe('-40.000000')
    expect(result.terms.floor).toBe('-40.000000')
    expect(result.residual).toBe('0.000000')
  })

  for (const tz of ['Pacific/Kiritimati', 'Pacific/Midway']) {
    it(`gives the same answer on a server whose session TimeZone is ${tz}`, async () => {
      const tzClient = postgres(t.url, {
        max: 1,
        idle_timeout: 5,
        connection: { TimeZone: tz },
      })
      try {
        const [{ tz: actual }] = await tzClient<
          { tz: string }[]
        >`SELECT current_setting('TimeZone') AS tz`
        expect(actual).toBe(tz)

        const tzDb = drizzle(tzClient, { schema })
        const shifted = await computeAbDecomposition(tzDb, {
          startIso: '2026-06-01T00:00:00.000Z',
          endIso: '2026-07-01T00:00:00.000Z',
        })

        expect(shifted.sectionA).toBe('56.000000')
        expect(shifted.sectionB).toBe('16.000000')
        expect(shifted.delta).toBe('-40.000000')
        expect(shifted.terms.floor).toBe('-40.000000')
        expect(shifted.terms.unreconciledApiLag).toBe('0.000000')
        expect(shifted.terms.unreconciledApiStale).toBe('0.000000')
        expect(shifted.residual).toBe('0.000000')
      } finally {
        await tzClient.end({ timeout: 5 })
      }
    })
  }
})
