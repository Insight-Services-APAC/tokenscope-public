// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, seedAbDecompositionPlantings } from '../helpers/known-outcome-fixture'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import handler, { classifyDecomposition } from '../../../server/api/v1/admin/diagnostics/ab-decomposition.get'
import type { AbDecompositionResult } from '../../../server/usage/ab-decomposition'
import {
  AB_DECOMPOSITION_TERMS,
  type AbDecompositionTermName,
} from '../../../shared/usage/ab-decomposition-terms'
import {
  REPORT_VISIBILITY_PERSONAS,
  baselineGrants,
  grantsToScopes,
} from '../../../shared/auth/report-visibility'

let t: TestDb
let regionId: string
let adminId: string

function ev(opts: { session: Session; query?: Record<string, string> }) {
  const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
  const path = `/api/v1/admin/diagnostics/ab-decomposition${qs}`
  const headers: Record<string, string> = {}
  const e = {
    path,
    node: {
      req: {
        method: 'GET',
        url: path,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof handler>[0]
}

const sess = (role: Session['role'], teammateId: string): Session => ({
  teammateId,
  email: `abd-${role}@x.test`,
  displayName: role,
  role,
  regionId,
  orgPath: 'apac',
})

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const ids = await seedKnownOutcomeCompany(t)
  await seedAbDecompositionPlantings(t, ids)
  regionId = ids.regionApac
  adminId = ids.alice
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('GET /admin/diagnostics/ab-decomposition', () => {
  it('returns every named term, a zero residual, and the computed dominance verdict', async () => {
    const res = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2026-05' } }),
    )) as {
      reachable: boolean
      delta: string
      residual: string
      terms: Record<string, string>
      termOrder: string[]
      verdict: string
      nonCodeShareOfExplained: number
      window: { startIso: string; endIso: string }
    }

    expect(res.reachable).toBe(true)
    expect(res.delta).toBe('-38.000000')
    expect(res.residual).toBe('0.000000')
    expect(res.termOrder).toEqual([...AB_DECOMPOSITION_TERMS])
    expect(res.terms.nonCodeSurfaces).toBe('0.000000')
    expect(res.terms.licenceLanes).toBe('40.000000')
    expect(res.terms.copilotAgentUsage).toBe('0.000000')
    expect(res.terms.copilotUsageGap).toBe('-25.000000')
    expect(res.terms.unreconciledApiLag).toBe('23.000000')
    expect(res.terms.unreconciledApiStale).toBe('-11.000000')
    expect(res.terms.chargebackExemptUsage).toBe('-50.000000')

    expect(res.verdict).toBe('non-code-does-not-dominate')
    expect(res.nonCodeShareOfExplained).toBeCloseTo(0, 6)

    expect(res.window.startIso).toBe('2026-05-01T00:00:00.000Z')
    expect(res.window.endIso).toBe('2026-06-01T00:00:00.000Z')
  })

  it('carries the unhomed cause split, reconciled against the figure the card renders', async () => {
    const res = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2026-05' } }),
    )) as {
      diagnostics: { unhomedChargeUsd: string }
      unhomed: {
        unhomedUsd: string
        residualUsd: string
        reconciles: boolean
        causes: { cause: string; usd: string; placementFailure: boolean }[]
        worklists: { cause: string; bucketUsd: string }[]
        history: { month: string; selected: boolean }[]
        placementConfig: { activeCostOwningUnits: number; unitsWithCostCentreCode: number }
      } | null
      unhomedError: string | null
    }

    expect(res.unhomedError).toBeNull()
    expect(res.unhomed).not.toBeNull()
    const u = res.unhomed!

    expect(u.unhomedUsd).toBe(res.diagnostics.unhomedChargeUsd)
    expect(u.unhomedUsd).toBe('17.000000')
    expect(u.residualUsd).toBe('0.000000')
    expect(u.reconciles).toBe(true)

    const by = Object.fromEntries(u.causes.map((c) => [c.cause, c.usd]))
    expect(by['no-cost-owning-ancestor']).toBe('17.000000')
    expect(by['no-region']).toBe('0.000000')
    expect(by['region-no-unit']).toBe('0.000000')
    expect(by['pooled-copilot']).toBe('0.000000')
    expect(u.causes.find((c) => c.cause === 'pooled-copilot')!.placementFailure).toBe(false)

    expect(u.placementConfig.activeCostOwningUnits).toBe(5)
    expect(u.placementConfig.unitsWithCostCentreCode).toBe(0)

    expect(u.history).toHaveLength(6)
    expect(u.history[0]!.month).toBe('2026-05')
    expect(u.history.filter((h) => h.selected).map((h) => h.month)).toEqual(['2026-05'])
  })

  it('anchors the trend on the LAST month of a range, not the first', async () => {
    const res = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2026-02', to: '2026-05' } }),
    )) as { unhomed: { history: { month: string; selected: boolean }[] } | null }

    expect(res.unhomed).not.toBeNull()
    const months = res.unhomed!.history.map((h) => h.month)
    expect(months).toEqual(['2026-05', '2026-04', '2026-03', '2026-02', '2026-01', '2025-12'])
    expect(res.unhomed!.history.filter((h) => h.selected).map((h) => h.month)).toEqual(['2026-05'])
  })

  it('blanks ONLY the cause split when its sub-probe fails, and says why', async () => {
    await t.client.unsafe('ALTER TABLE provider_org RENAME TO provider_org_hidden')
    let res: {
      reachable: boolean
      residual: string
      diagnostics: { unhomedChargeUsd: string }
      unhomed: unknown
      unhomedError: string | null
      unhomedErrorCorrelationId: string | null
      unhomedWorklistCap: number
    }
    try {
      res = (await handler(
        ev({ session: sess('platform-admin', adminId), query: { from: '2026-05' } }),
      )) as typeof res
    } finally {
      await t.client.unsafe('ALTER TABLE provider_org_hidden RENAME TO provider_org')
    }

    expect(res.unhomed).toBeNull()
    expect(res.unhomedError).not.toBeNull()
    expect(typeof res.unhomedError).toBe('string')
    expect(res.unhomedErrorCorrelationId).not.toBeNull()
    expect(res.unhomedError).not.toContain('provider_org')

    expect(res.reachable).toBe(true)
    expect(res.residual).toBe('0.000000')
    expect(res.diagnostics.unhomedChargeUsd).toBe('17.000000')
    expect(res.unhomedWorklistCap).toBeGreaterThan(0)

    const healed = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2026-05' } }),
    )) as { unhomed: unknown; unhomedError: string | null }
    expect(healed.unhomedError).toBeNull()
    expect(healed.unhomed).not.toBeNull()
  })

  it('resolves the BASELINE grants per persona from the same primitive enforcement uses', async () => {
    type VisRes = {
      visibility: {
        personas: { key: string; label: string; scopes: string[] }[]
        elevated: { teammates: number; operational: number; finance: number; finops: number }
      }
    }
    const res = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2026-05' } }),
    )) as VisRes

    expect(res.visibility.personas.map((p) => p.key)).toEqual(
      REPORT_VISIBILITY_PERSONAS.map((p) => p.key),
    )
    for (const p of res.visibility.personas) {
      const def = REPORT_VISIBILITY_PERSONAS.find((x) => x.key === p.key)!
      expect(p.scopes).toEqual(grantsToScopes(baselineGrants(def.role, def.ownsCostCentre)))
    }
    expect(res.visibility.personas.find((p) => p.key === 'cost-centre-owner')!.scopes).not.toContain(
      'Business Units (all)',
    )
    const gfoScopes = res.visibility.personas.find((p) => p.key === 'platform-admin')!.scopes
    expect(gfoScopes).toContain('Region (all regions + every region)')
    expect(gfoScopes).toContain('Business Units (all)')
    expect(gfoScopes).toContain('Finance (whole company)')
    expect(res.visibility.elevated).toEqual({ teammates: 0, operational: 0, finance: 0, finops: 0 })
  })

  it('elevated counts ACTIVE grants live — the one fact baselineGrants cannot show', async () => {
    await t.client`INSERT INTO report_access_grant (teammate_id, permission, granted_by)
      VALUES (${adminId}::uuid, 'operational', NULL), (${adminId}::uuid, 'finance', NULL), (${adminId}::uuid, 'finops', NULL)`
    try {
      const res = (await handler(
        ev({ session: sess('platform-admin', adminId), query: { from: '2026-05' } }),
      )) as { visibility: { elevated: { teammates: number; operational: number; finance: number; finops: number } } }
      expect(res.visibility.elevated).toEqual({ teammates: 1, operational: 1, finance: 1, finops: 1 })
    } finally {
      await t.client`DELETE FROM report_access_grant WHERE teammate_id = ${adminId}::uuid`
    }
  })

  it('rolls a from..to range up to the exclusive end of the LAST month', async () => {
    const res = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2026-05', to: '2026-06' } }),
    )) as { window: { startIso: string; endIso: string }; residual: string }

    expect(res.window.startIso).toBe('2026-05-01T00:00:00.000Z')
    expect(res.window.endIso).toBe('2026-07-01T00:00:00.000Z')
    expect(res.residual).toBe('0.000000')
  })

  it('rolls December to the following January, not month 13', async () => {
    const res = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2025-12' } }),
    )) as { window: { endIso: string } }
    expect(res.window.endIso).toBe('2026-01-01T00:00:00.000Z')
  })

  it('allows platform-admin', async () => {
    const res = (await handler(
      ev({ session: sess('platform-admin', adminId), query: { from: '2026-05' } }),
    )) as { reachable: boolean }
    expect(res.reachable).toBe(true)
  })

  it('denies a REGION admin, who would otherwise read every region', async () => {
    await expect(
      handler(ev({ session: sess('admin', adminId), query: { from: '2026-05' } })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('denies a developer', async () => {
    await expect(
      handler(ev({ session: sess('developer', adminId), query: { from: '2026-05' } })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('rejects a non-month-aligned window rather than returning a wrong number', async () => {
    await expect(
      handler(ev({ session: sess('platform-admin', adminId), query: { from: '2026-05-15' } })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('rejects an inverted range', async () => {
    await expect(
      handler(ev({ session: sess('platform-admin', adminId), query: { from: '2026-06', to: '2026-05' } })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('requires the from parameter', async () => {
    await expect(
      handler(ev({ session: sess('platform-admin', adminId) })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('classifyDecomposition', () => {
  const base = (terms: Partial<Record<string, string>>, residual = '0.000000'): AbDecompositionResult =>
    ({
      sectionA: '0',
      sectionB: '0',
      delta: '0',
      residual,
      diagnostics: {
        unhomedChargeUsd: '0.000000',
        quarantinedOtelUsd: '0.000000',
        codingAgentInSectionAUsd: '0.000000',
        codingAgentRawUsd: '0.000000',
        nonCodeSurfacesInSectionAUsd: '0.000000',
        nonCodeSurfacesRawUsd: '0.000000',
      },
      terms: {
        ...(Object.fromEntries(
          AB_DECOMPOSITION_TERMS.map((name) => [name, '0.000000']),
        ) as Record<AbDecompositionTermName, string>),
        ...terms,
      },
    }) as AbDecompositionResult

  it('reports residual-non-zero before any dominance claim', () => {
    const r = classifyDecomposition(base({ nonCodeSurfaces: '999.000000' }, '5.000000'))
    expect(r.verdict).toBe('residual-non-zero')
    expect(r.nonCodeShareOfExplained).toBeNull()
  })

  it('reports no-delta when every term is zero, rather than dividing by zero', () => {
    const r = classifyDecomposition(base({}))
    expect(r.verdict).toBe('no-delta')
    expect(r.nonCodeShareOfExplained).toBeNull()
  })

  it('measures dominance on ABSOLUTE contributions so opposite signs cannot cancel', () => {
    const r = classifyDecomposition(
      base({ nonCodeSurfaces: '100.000000', quarantine: '500.000000', floor: '-500.000000' }),
    )
    expect(r.verdict).toBe('non-code-does-not-dominate')
    expect(r.nonCodeShareOfExplained).toBeCloseTo(100 / 1100, 6)
  })

  it('does not call a bare majority-of-one dominant at exactly 50%', () => {
    const r = classifyDecomposition(
      base({ nonCodeSurfaces: '50.000000', quarantine: '50.000000' }),
    )
    expect(r.verdict).toBe('non-code-does-not-dominate')
  })

  it('counts a NEGATIVE non-Code term toward dominance', () => {
    const r = classifyDecomposition(
      base({ nonCodeSurfaces: '-80.000000', quarantine: '10.000000' }),
    )
    expect(r.verdict).toBe('non-code-dominates')
  })

  it('does NOT call an exact 50% tie dominant (integer, not float, arithmetic)', () => {
    const terms = {
      nonCodeSurfaces: '1.000015',
      licenceLanes: '0.500007',
      floor: '-0.500008',
    }
    const floatShare =
      Math.abs(Number(terms.nonCodeSurfaces)) /
      (Math.abs(Number(terms.nonCodeSurfaces)) +
        Math.abs(Number(terms.licenceLanes)) +
        Math.abs(Number(terms.floor)))
    expect(floatShare).toBeGreaterThan(0.5)

    const r = classifyDecomposition(base(terms))
    expect(r.verdict).toBe('non-code-does-not-dominate')
  })

  it('counts a NEGATIVE non-Code term by magnitude, not sign', () => {
    const r = classifyDecomposition(base({ nonCodeSurfaces: '-90.000000', floor: '10.000000' }))
    expect(r.verdict).toBe('non-code-dominates')
  })
})
