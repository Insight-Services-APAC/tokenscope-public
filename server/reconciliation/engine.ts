import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import type { ReconciledLine, ReconcileResult, ReconcileCategory } from './types'
import { createGovernanceKeyCache, resolveGovernanceKeyForLine } from './governance-keys'

type Db = PostgresJsDatabase<typeof schema>

export interface ReconcileEngineOptions {
  now?: Date
  epsilonUsd?: number
  lagBufferHours?: number
  runId?: string | null
}

const DEFAULT_EPSILON_USD = 0.01
const DEFAULT_LAG_BUFFER_HOURS = 48

const OTEL_INVISIBLE: ReadonlySet<ReconcileCategory> = new Set<ReconcileCategory>([
  'copilot_coding_agent',
  'web_search',
  'code_execution',
  'priority_tier',
])

const CATEGORY_TOOL: Partial<Record<ReconcileCategory, string>> = {
  model_tokens: 'claude-code',
  copilot_interactive: 'copilot-cli',
  copilot_coding_agent: 'copilot-agent',
}

export type Disposition = 'untagged' | 'walk_back' | 'matched' | 'no_install' | 'ingest_only'

export interface Classification {
  disposition: Disposition
  lagState: 'within_buffer' | 'settled' | null
  deltaUsd: number
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

function periodEndUtc(periodDate: string): Date {
  const end = new Date(`${periodDate}T00:00:00.000Z`)
  end.setUTCDate(end.getUTCDate() + 1)
  return end
}

function hoursSince(from: Date, now: Date): number {
  return (now.getTime() - from.getTime()) / 3_600_000
}

export function classifyDelta(args: {
  actualUsd: number
  otelUsd: number
  category: ReconcileCategory
  periodDate: string
  hasOtelHistory: boolean
  now: Date
  epsilonUsd: number
  lagBufferHours: number
}): Classification {
  const { actualUsd, otelUsd, category, periodDate, hasOtelHistory, now, epsilonUsd, lagBufferHours } =
    args
  const deltaUsd = round6(actualUsd - otelUsd)

  if (category === 'copilot_coding_agent') {
    return { disposition: 'ingest_only', lagState: null, deltaUsd }
  }

  if (Math.abs(deltaUsd) <= epsilonUsd) {
    return { disposition: 'matched', lagState: null, deltaUsd }
  }

  if (deltaUsd > 0) {
    if (!hasOtelHistory && !OTEL_INVISIBLE.has(category)) {
      return { disposition: 'no_install', lagState: null, deltaUsd }
    }
    return { disposition: 'untagged', lagState: null, deltaUsd }
  }

  const settled = hoursSince(periodEndUtc(periodDate), now) >= lagBufferHours
  return { disposition: 'walk_back', lagState: settled ? 'settled' : 'within_buffer', deltaUsd }
}

interface TeammateDims {
  regionId: string
  orgUnitId: string
  costOwningUnitId: string | null
}

function aggregateByConflictKey(lines: ReconciledLine[]): ReconciledLine[] {
  const merged = new Map<string, { line: ReconciledLine; raws: unknown[] }>()
  for (const line of lines) {
    const teammateKey = line.subject.kind === 'teammate' ? line.subject.teammateId : ''
    const key = [line.provider, line.enterpriseRef, line.periodDate, line.category, line.subject.kind, teammateKey].join('|')
    const prev = merged.get(key)
    if (!prev) {
      merged.set(key, { line: { ...line }, raws: [line.raw] })
      continue
    }
    const quantity = prev.line.unit.quantity + line.unit.quantity
    const amountUsd = Number(prev.line.amountUsd) + Number(line.amountUsd)
    prev.line = {
      ...prev.line,
      unit: { ...prev.line.unit, quantity },
      amountUsd: amountUsd.toFixed(6),
      rateUsdPerUnit: quantity > 0 ? (amountUsd / quantity).toFixed(8) : prev.line.rateUsdPerUnit,
    }
    prev.raws.push(line.raw)
  }
  return [...merged.values()].map(({ line, raws }) =>
    raws.length === 1 ? line : { ...line, raw: raws },
  )
}

export async function runReconcileEngine(
  db: Db,
  lines: ReconciledLine[],
  opts: ReconcileEngineOptions = {},
): Promise<ReconcileResult> {
  const now = opts.now ?? new Date()
  const epsilonUsd = opts.epsilonUsd ?? DEFAULT_EPSILON_USD
  const lagBufferHours = opts.lagBufferHours ?? DEFAULT_LAG_BUFFER_HOURS
  const runId = opts.runId ?? null

  const result: ReconcileResult = {
    linesProcessed: 0,
    recordsWritten: 0,
    over: 0,
    under: 0,
    matched: 0,
    skippedUnresolved: 0,
    skippedInvalid: 0,
  }

  const dimsCache = new Map<string, TeammateDims | null>()
  const historyCache = new Map<string, boolean>()
  const govKeyCache = createGovernanceKeyCache()

  const validLines: ReconciledLine[] = []
  for (const line of lines) {
    result.linesProcessed += 1
    const usd = Number(line.amountUsd)
    const lineRate = Number(line.rateUsdPerUnit)
    if (
      String(line.amountUsd).trim() === '' ||
      !Number.isFinite(usd) ||
      (line.unit.unitType === 'ai-credits' &&
        (String(line.rateUsdPerUnit).trim() === '' || !Number.isFinite(lineRate)))
    ) {
      result.skippedInvalid += 1
      continue
    }
    validLines.push(line)
  }

  for (const line of aggregateByConflictKey(validLines)) {
    const scope = line.subject.kind === 'org' ? 'org' : 'teammate'
    const teammateId = line.subject.kind === 'teammate' ? line.subject.teammateId : null
    const tool = CATEGORY_TOOL[line.category]
    const actualUsd = Number(line.amountUsd)
    const rate = Number(line.rateUsdPerUnit)

    let otelUsd = 0
    let hasOtelHistory = false
    if (scope === 'teammate' && teammateId && tool && !OTEL_INVISIBLE.has(line.category)) {
      const telemetryFilter =
        line.unit.unitType === 'ai-credits' ? sql`` : sql`AND cost_basis <> 'telemetry-only'`
      const [agg] = await db.execute<{ usd: string; credits: string }>(sql`
        SELECT COALESCE(SUM(cost_usd), 0)::text AS usd,
               COALESCE(SUM(credit_qty), 0)::text AS credits
        FROM attribution_record
        WHERE teammate_id = ${teammateId}::uuid
          -- why(perf): a bare range on ts_event lets the planner prune other months and use (teammate_id, ts_event)
          AND ts_event >= (${line.periodDate}::date::timestamp AT TIME ZONE 'UTC')
          AND ts_event < ((${line.periodDate}::date + 1)::timestamp AT TIME ZONE 'UTC')
          AND tool = ${tool}
          ${telemetryFilter}
      `)
      otelUsd =
        line.unit.unitType === 'ai-credits'
          ? round6(Number(agg?.credits ?? 0) * rate)
          : Number(agg?.usd ?? 0)

      const historyKey = `${teammateId}:${tool}`
      if (historyCache.has(historyKey)) {
        hasOtelHistory = historyCache.get(historyKey)!
      } else {
        const [h] = await db.execute<{ has: boolean }>(sql`
          SELECT EXISTS(
            SELECT 1 FROM attribution_record WHERE teammate_id = ${teammateId}::uuid AND tool = ${tool}
          ) AS has
        `)
        hasOtelHistory = h?.has ?? false
        historyCache.set(historyKey, hasOtelHistory)
      }
    }

    const cls = classifyDelta({
      actualUsd,
      otelUsd,
      category: line.category,
      periodDate: line.periodDate,
      hasOtelHistory,
      now,
      epsilonUsd,
      lagBufferHours,
    })

    if (cls.disposition === 'matched') {
      result.matched += 1
      continue
    }

    let regionId: string | null = null
    let orgUnitId: string | null = null
    let costOwningUnitId: string | null = line.subject.kind === 'org' ? line.subject.costOwningUnitId : null
    if (teammateId) {
      let dims = dimsCache.get(teammateId)
      if (dims === undefined) {
        const [row] = await db.execute<{ region_id: string; org_unit_id: string; cost_owning_unit_id: string | null }>(sql`
          SELECT t.region_id::text AS region_id, t.org_unit_id::text AS org_unit_id,
                 c.cost_owning_unit_id::text AS cost_owning_unit_id
          FROM teammate t
          LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
          WHERE t.id = ${teammateId}::uuid
        `)
        dims = row ? { regionId: row.region_id, orgUnitId: row.org_unit_id, costOwningUnitId: row.cost_owning_unit_id } : null
        dimsCache.set(teammateId, dims)
      }
      if (!dims) {
        result.skippedUnresolved += 1
        continue
      }
      regionId = dims.regionId
      orgUnitId = dims.orgUnitId
      costOwningUnitId = costOwningUnitId ?? dims.costOwningUnitId
    }

    if (cls.disposition === 'walk_back') result.under += 1
    else result.over += 1

    const actualQtyParam = Number.isFinite(line.unit.quantity) ? line.unit.quantity.toFixed(6) : null
    const actualUsdParam = actualUsd.toFixed(6)
    const otelAttributedUsd = round6(otelUsd).toFixed(6)
    const deltaParam = cls.deltaUsd.toFixed(6)
    const rawJson = JSON.stringify(line.raw ?? null)

    const govKey = await resolveGovernanceKeyForLine(db, govKeyCache, {
      provider: line.provider,
      enterpriseRef: line.enterpriseRef,
      licenseOrg: line.licenseOrg,
    })
    const govKeyStatus = govKey.providerOrgId || govKey.providerEnterpriseId ? 'resolved' : 'unresolved'

    // why(invariant): the table lock comes first, in its own statement, so the floor read next is the one a finished retirement left; a day below it is logged as arrived after archive and not written, so a provider correction cannot change a figure the retirement proved equal.
    const wrote = await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE reconciliation_record IN ROW EXCLUSIVE MODE`)
      const [floor] = [
        ...(await tx.execute<{ below: boolean }>(sql`
          SELECT ${line.periodDate}::date < COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS below`)),
      ]
      if (floor?.below) {
        await tx.execute(sql`
          INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
          VALUES (${`reconciliation:${line.provider}:${line.enterpriseRef}`}, ${line.periodDate}::date, ${line.provider}, now(), now(), 1)
          ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(), passes = provider_usage_late_arrival.passes + 1`)
        return false
      }
      await tx.execute(sql`
      INSERT INTO reconciliation_record (
        provider, enterprise_ref, license_org, period_date, category, scope,
        teammate_id, region_id, org_unit_id, cost_owning_unit_id,
        actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd,
        spend_class, indicative_reason, disposition, lag_state, raw, status, run_id,
        provider_org_id, provider_enterprise_id, governance_key_status
      ) VALUES (
        ${line.provider}, ${line.enterpriseRef}, ${line.licenseOrg}, ${line.periodDate}::date,
        ${line.category}, ${scope},
        ${teammateId}, ${regionId}, ${orgUnitId}, ${costOwningUnitId},
        ${actualQtyParam}::numeric, ${line.unit.unitType}, ${actualUsdParam}::numeric,
        ${otelAttributedUsd}::numeric, ${deltaParam}::numeric,
        ${line.spendClass}, ${line.indicativeReason ?? null}, ${cls.disposition}, ${cls.lagState},
        ${rawJson}::jsonb, 'proposed', ${runId},
        ${govKey.providerOrgId}::uuid, ${govKey.providerEnterpriseId}::uuid, ${govKeyStatus}
      )
      ON CONFLICT (
        provider, enterprise_ref, period_date, category, scope,
        (COALESCE(teammate_id, '00000000-0000-0000-0000-000000000000'::uuid))
      ) WHERE status = 'proposed'
      DO UPDATE SET
        license_org = EXCLUDED.license_org,
        region_id = EXCLUDED.region_id,
        org_unit_id = EXCLUDED.org_unit_id,
        cost_owning_unit_id = EXCLUDED.cost_owning_unit_id,
        provider_org_id = EXCLUDED.provider_org_id,
        provider_enterprise_id = EXCLUDED.provider_enterprise_id,
        governance_key_status = EXCLUDED.governance_key_status,
        actual_qty = EXCLUDED.actual_qty,
        actual_unit_type = EXCLUDED.actual_unit_type,
        actual_usd = EXCLUDED.actual_usd,
        otel_attributed_usd = EXCLUDED.otel_attributed_usd,
        delta_usd = EXCLUDED.delta_usd,
        spend_class = EXCLUDED.spend_class,
        indicative_reason = EXCLUDED.indicative_reason,
        disposition = EXCLUDED.disposition,
        lag_state = EXCLUDED.lag_state,
        raw = EXCLUDED.raw,
        run_id = EXCLUDED.run_id,
        computed_at = now()
      WHERE (reconciliation_record.raw,
             reconciliation_record.license_org, reconciliation_record.region_id,
             reconciliation_record.org_unit_id, reconciliation_record.cost_owning_unit_id,
             reconciliation_record.provider_org_id, reconciliation_record.provider_enterprise_id,
             reconciliation_record.governance_key_status, reconciliation_record.actual_qty,
             reconciliation_record.actual_unit_type, reconciliation_record.actual_usd,
             reconciliation_record.otel_attributed_usd, reconciliation_record.delta_usd,
             reconciliation_record.spend_class, reconciliation_record.indicative_reason,
             reconciliation_record.disposition, reconciliation_record.lag_state)
        IS DISTINCT FROM
            (EXCLUDED.raw,
             EXCLUDED.license_org, EXCLUDED.region_id,
             EXCLUDED.org_unit_id, EXCLUDED.cost_owning_unit_id,
             EXCLUDED.provider_org_id, EXCLUDED.provider_enterprise_id,
             EXCLUDED.governance_key_status, EXCLUDED.actual_qty,
             EXCLUDED.actual_unit_type, EXCLUDED.actual_usd,
             EXCLUDED.otel_attributed_usd, EXCLUDED.delta_usd,
             EXCLUDED.spend_class, EXCLUDED.indicative_reason,
             EXCLUDED.disposition, EXCLUDED.lag_state)
    `)
      return true
    })
    if (!wrote) continue
    result.recordsWritten += 1
  }

  return result
}
