import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { consola } from 'consola'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { getValidated } from '../../../../utils/validated-body'
import { classifyProbeError } from '../../../../utils/redact-probe-error'
import {
  computeAbDecomposition,
  AB_DECOMPOSITION_TERMS,
  type AbDecompositionResult,
} from '../../../../usage/ab-decomposition'
import {
  computeUnhomedCauses,
  UNHOMED_WORKLIST_CAP,
  UNHOMED_HISTORY_MONTHS,
  type UnhomedProbeResult,
} from '../../../../usage/unhomed-causes'
import {
  REPORT_VISIBILITY_PERSONAS,
  baselineGrants,
  grantsToScopes,
} from '../../../../../shared/auth/report-visibility'

const monthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM (e.g. 2026-05)')

function currentUtcMonth(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
}

const querySchema = z
  .object({
    from: monthSchema,
    to: monthSchema.optional(),
  })
  .transform((q) => ({ from: q.from, to: q.to ?? q.from }))
  .refine((q) => q.from <= q.to, {
    message: 'from must not be after to',
    path: ['from'],
  })
  .refine((q) => q.to <= currentUtcMonth(), {
    message:
      'month must not be in the future — a month that has not happened has nothing to decompose',
    path: ['to'],
  })

function monthStartIso(month: string): string {
  return `${month}-01T00:00:00.000Z`
}

function monthEndIso(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const y2 = m === 12 ? y + 1 : y
  const m2 = m === 12 ? 1 : m + 1
  return `${y2}-${String(m2).padStart(2, '0')}-01T00:00:00.000Z`
}

export type AbDecompositionVerdict =
  | 'residual-non-zero'
  | 'no-delta'
  | 'non-code-dominates'
  | 'non-code-does-not-dominate'

export function classifyDecomposition(result: AbDecompositionResult): {
  verdict: AbDecompositionVerdict
  nonCodeShareOfExplained: number | null
} {
  if (Number(result.residual) !== 0) {
    return { verdict: 'residual-non-zero', nonCodeShareOfExplained: null }
  }
  const micro = (v: string): bigint => BigInt(
    Math.round(Number(v) * 1_000_000),
  )
  const absTotal = AB_DECOMPOSITION_TERMS.reduce((acc, t) => {
    const m = micro(result.terms[t])
    return acc + (m < 0n ? -m : m)
  }, 0n)
  if (absTotal === 0n) {
    return { verdict: 'no-delta', nonCodeShareOfExplained: null }
  }
  const nonCodeAbs = ((m) => (m < 0n ? -m : m))(micro(result.terms.nonCodeSurfaces))
  const dominates = 2n * nonCodeAbs > absTotal
  return {
    verdict: dominates ? 'non-code-dominates' : 'non-code-does-not-dominate',
    nonCodeShareOfExplained: Number(nonCodeAbs) / Number(absTotal),
  }
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const q = await getValidated(event, querySchema)

  const window = { startIso: monthStartIso(q.from), endIso: monthEndIso(q.to) }

  return withRequestRls(event, async (db) => {
    try {
      const result = await computeAbDecomposition(db, window)
      const { verdict, nonCodeShareOfExplained } = classifyDecomposition(result)

      let unhomed: UnhomedProbeResult | null = null
      let unhomedError: string | null = null
      let unhomedErrorCorrelationId: string | null = null
      try {
        unhomed = await db.transaction(async (sp) => computeUnhomedCauses(sp, window, q.to))
        if (!unhomed.reconciles) {
          consola.warn('[ab-decomposition] unhomed split does not reconcile', {
            from: q.from,
            to: q.to,
            residual: unhomed.residualUsd,
          })
        }
      } catch (err) {
        const c = classifyProbeError(err, 'diagnostics:unhomed-causes')
        unhomedError = c.reason
        unhomedErrorCorrelationId = c.correlationId
      }

      const [present] = [
        ...(await db.execute<{ present: boolean }>(sql`
          SELECT to_regclass('report_access_grant') IS NOT NULL AS present`)),
      ]
      let elevated = { teammates: 0, operational: 0, finance: 0, finops: 0 }
      if (present?.present) {
        const [counts] = [
          ...(await db.execute<{ teammates: string; operational: string; finance: string; finops: string }>(sql`
            SELECT COUNT(DISTINCT teammate_id)::text AS teammates,
                   COUNT(*) FILTER (WHERE permission = 'operational')::text AS operational,
                   COUNT(*) FILTER (WHERE permission = 'finance')::text AS finance,
                   COUNT(*) FILTER (WHERE permission = 'finops')::text AS finops
            FROM report_access_grant
            WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`)),
        ]
        elevated = {
          teammates: Number(counts?.teammates ?? 0),
          operational: Number(counts?.operational ?? 0),
          finance: Number(counts?.finance ?? 0),
          finops: Number(counts?.finops ?? 0),
        }
      }
      const visibility = {
        personas: REPORT_VISIBILITY_PERSONAS.map((p) => ({
          key: p.key,
          label: p.label,
          scopes: grantsToScopes(baselineGrants(p.role, p.ownsCostCentre)),
        })),
        elevated,
      }

      if (verdict === 'residual-non-zero') {
        consola.warn('[ab-decomposition] non-zero residual', {
          from: q.from,
          to: q.to,
          residual: result.residual,
        })
      }

      return {
        reachable: true,
        window: { from: q.from, to: q.to, ...window },
        ...result,
        termOrder: AB_DECOMPOSITION_TERMS,
        verdict,
        nonCodeShareOfExplained,
        unhomed,
        unhomedError,
        unhomedErrorCorrelationId,
        unhomedWorklistCap: UNHOMED_WORKLIST_CAP,
        unhomedHistoryMonths: UNHOMED_HISTORY_MONTHS,
        visibility,
      }
    } catch (err) {
      const { reason, correlationId } = classifyProbeError(err, 'diagnostics:ab-decomposition')
      return {
        reachable: false,
        error: reason,
        errorCorrelationId: correlationId,
        window: { from: q.from, to: q.to, ...window },
      }
    }
  })
})
