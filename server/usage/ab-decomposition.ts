import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import {
  AB_DECOMPOSITION_TERMS,
  type AbDecompositionTermName,
} from '../../shared/usage/ab-decomposition-terms'
import { NON_CODE_CLAUDE_TOOLS } from '../../shared/usage/surface'
import { corroboratedOtelDaily } from './corroborated-otel'
import { unhomedByMonthSql } from './unhomed-causes'
import {
  GITHUB_FIREWALL_EXCLUSIONS,
  GITHUB_USAGE_VIEW_TOOLS,
  COPILOT_CLI_TOOL,
  COPILOT_AGENT_TOOL,
} from '../../shared/usage/github-surface'
import { liveOf } from './m365-lane'

export { AB_DECOMPOSITION_TERMS } from '../../shared/usage/ab-decomposition-terms'
export type { AbDecompositionTermName } from '../../shared/usage/ab-decomposition-terms'

// why(rls): Db is Pick<..., 'execute'> so the RLS-scoped handle needs no cast; a cast at a call site is how a non-RLS handle slips in
type Db = Pick<PostgresJsDatabase<Record<string, never>>, 'execute'>

export interface AbDecompositionWindow {
  startIso: string
  endIso: string
}

export interface AbDecompositionResult {
  sectionA: string
  sectionB: string
  delta: string
  terms: Record<AbDecompositionTermName, string>
  residual: string
  diagnostics: {
    unhomedChargeUsd: string
    quarantinedOtelUsd: string
    codingAgentInSectionAUsd: string
    codingAgentRawUsd: string
    nonCodeSurfacesInSectionAUsd: string
    nonCodeSurfacesRawUsd: string
  }
}

function claudeCodeCorroboratedOtelDaily(startIso: string, endIso: string) {
  return corroboratedOtelDaily({
    startExpr: sql`${startIso}::timestamptz`,
    endExpr: sql`${endIso}::timestamptz`,
    extra: sql`AND ar.tool = 'claude-code'`,
    withTool: false,
    withTokens: false,
  })
}

const NUMERIC_ZERO = '0.000000'

function orZero(val: string | null | undefined): string {
  return val ?? NUMERIC_ZERO
}

export async function computeAbDecomposition(
  db: Db,
  window: AbDecompositionWindow,
): Promise<AbDecompositionResult> {
  const { startIso, endIso } = window

  consola.debug('[ab-decomposition] Computing for window', { startIso, endIso })

  const [sectionARow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(cost_usd), 0)::numeric(14,6)::text AS total
    FROM ${liveOf('v_complete_usage')} AS v_complete_usage
    WHERE ts_event >= ${startIso}::timestamptz AND ts_event < ${endIso}::timestamptz
      AND tool IS DISTINCT FROM ${M365_COPILOT_TOOL}
  `)
  const sectionA = orZero(sectionARow?.total)

  const [sectionBRow] = await db.execute<{ total: string; unhomed: string }>(sql`
    SELECT COALESCE(SUM(m.chargeable_usd), 0)::numeric(14,6)::text AS total,
           COALESCE(SUM(m.unhomed_usd), 0)::numeric(14,6)::text   AS unhomed
    FROM (${unhomedByMonthSql(startIso, endIso)}) m
  `)
  const sectionB = orZero(sectionBRow?.total)
  const unhomedChargeUsd = orZero(sectionBRow?.unhomed)

  const [deltaRow] = await db.execute<{ delta: string }>(sql`
    SELECT (${sectionB}::numeric(14,6) - ${sectionA}::numeric(14,6))::numeric(14,6)::text AS delta
  `)
  const delta = orZero(deltaRow?.delta)

  const nonCodeTools = [...NON_CODE_CLAUDE_TOOLS]
  const nonCodeToolsList = sql.join(
    nonCodeTools.map((t) => sql`${t}`),
    sql`, `,
  )
  const [nonCodeBRow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(bill_usd), 0)::numeric(14,6)::text AS total
    FROM v_finance_bill_chargeback
    WHERE tool IN (${nonCodeToolsList})
      AND period_date >= ${startIso}::date AND period_date < ${endIso}::date
  `)
  const [nonCodeARow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(a.cost_usd), 0)::numeric(14,6)::text AS total
    FROM actual_spend a
    WHERE a.tool IN (${nonCodeToolsList})
      AND NOT a.chargeback_exempt
      AND a.date >= ${startIso}::date AND a.date < ${endIso}::date
  `)
  const [nonCodeGapRow] = await db.execute<{ total: string }>(sql`
    SELECT (${orZero(nonCodeBRow?.total)}::numeric(14,6) - ${orZero(nonCodeARow?.total)}::numeric(14,6))::numeric(14,6)::text AS total
  `)
  const nonCodeSurfaces = orZero(nonCodeGapRow?.total)

  const [nonCodeInSectionARow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(cost_usd), 0)::numeric(14,6)::text AS total
    FROM ${liveOf('v_complete_usage')} AS v_complete_usage
    WHERE tool IN (${nonCodeToolsList})
      AND ts_event >= ${startIso}::timestamptz AND ts_event < ${endIso}::timestamptz
  `)
  const [nonCodeRawRow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(a.cost_usd), 0)::numeric(14,6)::text AS total
    FROM actual_spend a
    WHERE a.tool IN (${nonCodeToolsList})
      AND a.date >= ${startIso}::date AND a.date < ${endIso}::date
  `)
  const nonCodeSurfacesInSectionA = orZero(nonCodeInSectionARow?.total)
  const nonCodeSurfacesRaw = orZero(nonCodeRawRow?.total)

  const [licenceRow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(charge_usd), 0)::numeric(14,6)::text AS total
    FROM v_finance_copilot_pool_chargeback
    WHERE tool = 'copilot-license'
      AND period_month >= ${startIso}::date AND period_month < ${endIso}::date
  `)
  const licenceLanes = orZero(licenceRow?.total)

  const [copUsageBRow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(charge_usd), 0)::numeric(14,6)::text AS total
    FROM v_finance_copilot_pool_chargeback
    WHERE tool = 'copilot-usage'
      AND period_month >= ${startIso}::date AND period_month < ${endIso}::date
  `)
  const [copUsageARow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(cost_usd), 0)::numeric(14,6)::text AS total
    FROM ${liveOf('v_complete_usage')} AS v_complete_usage
    WHERE tool IN (${COPILOT_CLI_TOOL}, ${COPILOT_AGENT_TOOL})
      AND ts_event >= ${startIso}::timestamptz AND ts_event < ${endIso}::timestamptz
  `)
  const [copAgentRow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(usage_usd), 0)::numeric(14,6)::text AS total
    FROM v_teammate_usage_daily
    WHERE tool = ${COPILOT_AGENT_TOOL}
      AND day >= ${startIso}::date AND day < ${endIso}::date
  `)
  const codingAgentRaw = orZero(copAgentRow?.total)

  const [copAgentInARow] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(cost_usd), 0)::numeric(14,6)::text AS total
    FROM ${liveOf('v_complete_usage')} AS v_complete_usage
    WHERE tool = ${COPILOT_AGENT_TOOL}
      AND ts_event >= ${startIso}::timestamptz AND ts_event < ${endIso}::timestamptz
  `)
  const codingAgentInSectionA = orZero(copAgentInARow?.total)

  const [copAgentGapRow] = await db.execute<{ total: string }>(sql`
    SELECT (${codingAgentRaw}::numeric(14,6) - ${codingAgentInSectionA}::numeric(14,6))::numeric(14,6)::text AS total
  `)
  const copilotAgentUsage = orZero(copAgentGapRow?.total)

  const [copGapRow] = await db.execute<{ total: string }>(sql`
    SELECT (${orZero(copUsageBRow?.total)}::numeric(14,6)
          - ${orZero(copUsageARow?.total)}::numeric(14,6)
          - ${copilotAgentUsage}::numeric(14,6))::numeric(14,6)::text AS total
  `)
  const copilotUsageGap = orZero(copGapRow?.total)

  const [quarantineRow] = await db.execute<{ quarantined: string }>(sql`
    SELECT COALESCE(SUM(ar.cost_usd), 0)::numeric(14,6)::text AS quarantined
    FROM attribution_record ar
    WHERE ar.ts_event >= ${startIso}::timestamptz AND ar.ts_event < ${endIso}::timestamptz
      AND EXISTS (
        SELECT 1 FROM session_quarantine sq
        WHERE sq.teammate_id = ar.teammate_id
          AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
          AND sq.resolved_at IS NULL
          AND sq.reason = 'api-uncorroborated'
      )
  `)
  const quarantinedOtelUsd = orZero(quarantineRow?.quarantined)
  const quarantine = '0.000000'

  const [floorRow] = await db.execute<{ total: string }>(sql`
    WITH otel_daily AS (${claudeCodeCorroboratedOtelDaily(startIso, endIso)}),
    api_daily AS (
      SELECT a.teammate_id, a.date AS day, SUM(a.cost_usd) AS api_usd
      FROM actual_spend a
      WHERE a.tool = 'claude-code'
        AND a.date >= ${startIso}::date AND a.date < ${endIso}::date
      GROUP BY a.teammate_id, a.date
    )
    SELECT (-COALESCE(SUM(GREATEST(0, o.otel_usd - COALESCE(a.api_usd, 0))), 0))::numeric(14,6)::text AS total
    FROM otel_daily o
    LEFT JOIN api_daily a ON o.teammate_id = a.teammate_id AND o.day = a.day
    WHERE o.otel_usd > COALESCE(a.api_usd, 0)
  `)
  const floor = orZero(floorRow?.total)

  const sectionAReachingExclusions = [...GITHUB_USAGE_VIEW_TOOLS]
  const [exemptRow] = await db.execute<{ total: string }>(sql`
    SELECT (-COALESCE(SUM(a.cost_usd), 0))::numeric(14,6)::text AS total
    FROM actual_spend a
    WHERE a.chargeback_exempt
      AND a.tool NOT IN (${sql.join(
        sectionAReachingExclusions.map((t) => sql`${t}`),
        sql`, `,
      )})
      AND a.date >= ${startIso}::date AND a.date < ${endIso}::date
  `)
  const chargebackExemptUsage = orZero(exemptRow?.total)

  const firewallTools = [...GITHUB_FIREWALL_EXCLUSIONS]
  const [popRow] = await db.execute<{ total: string }>(sql`
    SELECT (-COALESCE(SUM(a.cost_usd), 0))::numeric(14,6)::text AS total
    FROM actual_spend a
    WHERE NOT a.chargeback_exempt
      AND a.tool NOT IN (${sql.join(
        firewallTools.map((t) => sql`${t}`),
        sql`, `,
      )})
      AND a.date >= ${startIso}::date AND a.date < ${endIso}::date
      AND NOT EXISTS (SELECT 1 FROM teammate t WHERE t.id = a.teammate_id)
  `)
  const populationDifference = orZero(popRow?.total)

  const homingLoss = NUMERIC_ZERO

  const [unreconciledRow] = await db.execute<{ lag: string; stale: string }>(sql`
    WITH otel_daily AS (${claudeCodeCorroboratedOtelDaily(startIso, endIso)}),
    api_daily AS (
      SELECT a.teammate_id, a.date AS day, SUM(a.cost_usd) AS api_usd
      FROM actual_spend a
      WHERE a.tool = 'claude-code'
        AND a.date >= ${startIso}::date AND a.date < ${endIso}::date
      GROUP BY a.teammate_id, a.date
    ),
    expected AS (
      SELECT a.teammate_id, a.day,
             GREATEST(0, a.api_usd - COALESCE(o.otel_usd, 0)) AS v
      FROM api_daily a
      LEFT JOIN otel_daily o ON o.teammate_id = a.teammate_id AND o.day = a.day
    ),
    materialised AS (
      SELECT u.teammate_id, u.day, SUM(u.cost_usd) AS v
      FROM unaccounted_usage u
      WHERE u.tool = 'claude-code' AND u.cost_usd > 0
        AND u.day >= ${startIso}::date AND u.day < ${endIso}::date
      GROUP BY u.teammate_id, u.day
    ),
    per_key AS (
      SELECT COALESCE(e.v, 0) - COALESCE(m.v, 0) AS d
      FROM expected e
      FULL OUTER JOIN materialised m
        ON m.teammate_id = e.teammate_id AND m.day = e.day
    )
    SELECT COALESCE(SUM(GREATEST(0, d)), 0)::numeric(14,6)::text AS lag,
           (-COALESCE(SUM(GREATEST(0, -d)), 0))::numeric(14,6)::text AS stale
    FROM per_key
  `)
  const unreconciledApiLag = orZero(unreconciledRow?.lag)
  const unreconciledApiStale = orZero(unreconciledRow?.stale)

  const terms: Record<AbDecompositionTermName, string> = {
    nonCodeSurfaces,
    licenceLanes,
    copilotAgentUsage,
    copilotUsageGap,
    quarantine,
    floor,
    chargebackExemptUsage,
    populationDifference,
    homingLoss,
    unreconciledApiLag,
    unreconciledApiStale,
  }

  const termValues = AB_DECOMPOSITION_TERMS.map((t) => terms[t])
  const [residualRow] = await db.execute<{ residual: string }>(sql`
    SELECT (${delta}::numeric(14,6) - (${sql.join(
      termValues.map((v) => sql`${v}::numeric(14,6)`),
      sql` + `,
    )}))::numeric(14,6)::text AS residual
  `)
  const residual = orZero(residualRow?.residual)

  consola.debug('[ab-decomposition] Result', {
    sectionA,
    sectionB,
    delta,
    terms,
    residual,
    unhomedChargeUsd,
  })

  return {
    sectionA,
    sectionB,
    delta,
    terms,
    residual,
    diagnostics: {
      unhomedChargeUsd,
      quarantinedOtelUsd,
      codingAgentInSectionAUsd: codingAgentInSectionA,
      codingAgentRawUsd: codingAgentRaw,
      nonCodeSurfacesInSectionAUsd: nonCodeSurfacesInSectionA,
      nonCodeSurfacesRawUsd: nonCodeSurfacesRaw,
    },
  }
}
