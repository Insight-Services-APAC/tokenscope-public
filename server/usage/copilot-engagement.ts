// why(provider): language shares use user_initiated_interaction_count where sent, else code_generation_activity_count; absent wire fields stay null
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { SpendWindow } from './complete-spend'
import { COPILOT_SURFACES, COPILOT_SURFACE_LABELS, type CopilotSurface } from '../../shared/usage/copilot-surface'
import type { RollupGate } from './rollup-gate'
import { spendBySurface, spendSurfacesNamed, toCents, UNSPLIT_KEY } from './spend'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface CopilotEngagement {
  interactions: number | null
  locKept: number | null
  locSuggested: number | null
  locDeleted: number | null
  locSuggestedToDelete: number | null
  keptPct: number | null
  generationActivity: number | null
  acceptanceActivity: number | null
  languages: Array<{ language: string; sharePct: number }> | null
  harnesses: Array<{ harness: string; sharePct: number }> | null
  ideActivityExcluded: boolean
  models: Array<{ model: string; sharePct: number }> | null
  surfaces: CopilotSurfaces | null
}

export type CopilotSurfaces =
  | { mode: 'money'; items: Array<{ surface: CopilotSurface | typeof UNSPLIT_KEY; label: string; usd: string }> }
  | { mode: 'labels'; items: Array<{ surface: CopilotSurface; label: string }> }

interface RawEnvelope {
  record?: unknown
}

function rawEnvelopes(raw: unknown): RawEnvelope[] {
  if (Array.isArray(raw)) return raw.filter((e): e is RawEnvelope => !!e && typeof e === 'object')
  if (raw && typeof raw === 'object') return [raw as RawEnvelope]
  return []
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function addPresent(acc: number | null, v: number | null): number | null {
  if (v === null) return acc
  return (acc ?? 0) + v
}

function entriesOf(v: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(v)) return []
  return v.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
}

interface LanguageWeights {
  uiic: Map<string, number>
  gen: Map<string, number>
}

function collectLanguageWeights(subtree: unknown, into: LanguageWeights): void {
  for (const e of entriesOf(subtree)) {
    const language =
      typeof e.language === 'string' && e.language.trim() !== '' ? e.language.trim() : null
    if (!language) continue
    const uiic = num(e.user_initiated_interaction_count)
    if (uiic !== null) into.uiic.set(language, (into.uiic.get(language) ?? 0) + uiic)
    const gen = num(e.code_generation_activity_count)
    if (gen !== null) into.gen.set(language, (into.gen.get(language) ?? 0) + gen)
  }
}

const HARNESS_SUBTREES = [
  ['totals_by_cli', 'Copilot CLI'],
  ['totals_by_copilot_app', 'Copilot App'],
] as const

function sharesOf(weights: Map<string, number>): Array<{ key: string; sharePct: number }> | null {
  let total = 0
  for (const w of weights.values()) if (w > 0) total += w
  if (total <= 0) return null
  return [...weights.entries()]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, w]) => ({ key, sharePct: Number(((w / total) * 100).toFixed(1)) }))
}

const reportedDays = (teammateId: string, window: SpendWindow) => sql`
      FROM reconciliation_record r
     WHERE r.provider = 'github'
       AND r.scope = 'teammate'
       AND r.teammate_id = ${teammateId}::uuid
       AND r.status NOT IN ('rejected', 'superseded')
       AND (r.period_date::timestamp AT TIME ZONE 'UTC') >= ${window.startIso}::timestamptz
       AND (r.period_date::timestamp AT TIME ZONE 'UTC') < ${window.endIso}::timestamptz`

// why(invariant): the page shows a Copilot row exactly when the opened row would have a day to describe, so both read the same days.
export const copilotReportedSql = (teammateId: string, window: SpendWindow) =>
  sql`EXISTS (SELECT 1 ${reportedDays(teammateId, window)})`

export async function copilotEngagement(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null = null,
): Promise<CopilotEngagement | null> {
  const rows = await tx.execute<{ raw: unknown }>(sql`
    SELECT DISTINCT ON (r.provider, r.enterprise_ref, r.period_date, r.category, r.scope, r.teammate_id)
           r.raw${reportedDays(teammateId, window)}
     ORDER BY r.provider, r.enterprise_ref, r.period_date, r.category, r.scope, r.teammate_id,
              CASE r.status WHEN 'applied' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END,
              r.computed_at DESC
  `)
  const effective = [...rows]
  if (effective.length === 0) return null

  let interactions: number | null = null
  let locKept: number | null = null
  let locSuggested: number | null = null
  let locDeleted: number | null = null
  let locSuggestedToDelete: number | null = null
  let generationActivity: number | null = null
  let acceptanceActivity: number | null = null
  const modelWeights = new Map<string, number>()
  const langModelWeights = { uiic: new Map<string, number>(), gen: new Map<string, number>() }
  const langFeatureWeights = { uiic: new Map<string, number>(), gen: new Map<string, number>() }
  const harnessWeights = new Map<string, number>()
  let harnessUnmeasured = false
  let ideActivityExcluded = false

  for (const row of effective) {
    for (const envelope of rawEnvelopes(row.raw)) {
      const record = envelope.record
      if (!record || typeof record !== 'object') continue
      const rec = record as Record<string, unknown>

      interactions = addPresent(interactions, num(rec.user_initiated_interaction_count))
      locKept = addPresent(locKept, num(rec.loc_added_sum))
      locSuggested = addPresent(locSuggested, num(rec.loc_suggested_to_add_sum))
      locDeleted = addPresent(locDeleted, num(rec.loc_deleted_sum))
      locSuggestedToDelete = addPresent(locSuggestedToDelete, num(rec.loc_suggested_to_delete_sum))
      generationActivity = addPresent(generationActivity, num(rec.code_generation_activity_count))
      acceptanceActivity = addPresent(acceptanceActivity, num(rec.code_acceptance_activity_count))

      for (const e of entriesOf(rec.totals_by_model_feature)) {
        const model = typeof e.model === 'string' && e.model.trim() !== '' ? e.model.trim() : null
        const w = num(e.user_initiated_interaction_count)
        if (!model || w === null) continue
        modelWeights.set(model, (modelWeights.get(model) ?? 0) + w)
      }

      collectLanguageWeights(rec.totals_by_language_model, langModelWeights)
      collectLanguageWeights(rec.totals_by_language_feature, langFeatureWeights)

      for (const [key, label] of HARNESS_SUBTREES) {
        const subtree = rec[key]
        if (!subtree || typeof subtree !== 'object') continue
        const requests = num((subtree as Record<string, unknown>).request_count)
        if (requests === null || requests < 0) harnessUnmeasured = true
        else harnessWeights.set(label, (harnessWeights.get(label) ?? 0) + requests)
      }
      if (entriesOf(rec.totals_by_ide).length > 0) ideActivityExcluded = true
    }
  }

  const models = sharesOf(modelWeights)
  const languageShares =
    sharesOf(langModelWeights.uiic) ??
    sharesOf(langModelWeights.gen) ??
    sharesOf(langFeatureWeights.uiic) ??
    sharesOf(langFeatureWeights.gen)

  const keptPct =
    locKept !== null && locSuggested !== null && locSuggested > 0
      ? Number(((locKept / locSuggested) * 100).toFixed(1))
      : null

  return {
    interactions,
    locKept,
    locSuggested,
    locDeleted,
    locSuggestedToDelete,
    keptPct,
    generationActivity,
    acceptanceActivity,
    languages: languageShares?.map((s) => ({ language: s.key, sharePct: s.sharePct })) ?? null,
    models: models?.map((s) => ({ model: s.key, sharePct: s.sharePct })) ?? null,
    harnesses: harnessUnmeasured
      ? null
      : (sharesOf(harnessWeights)?.map((s) => ({ harness: s.key, sharePct: s.sharePct })) ?? null),
    ideActivityExcluded,
    surfaces: await copilotSurfaces(tx, teammateId, window, gate),
  }
}

// why(provider): the money per surface is the lane's own (spendBySurface), so this card and the project page add up alike; a person-day GitHub prices only as a whole comes back as its own "not split" amount. Where nothing splits, the surfaces GitHub named for App-mode days still show as labels with no money.
export async function copilotSurfaces(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null = null,
): Promise<CopilotSurfaces | null> {
  const split = await spendBySurface(tx, { scope: { teammateId, gate }, window })
  const cut = toCents(split.rows, (r) => r.key)
  if (cut.length > 1) {
    return {
      mode: 'money',
      items: cut.map((r) => ({ surface: r.key as CopilotSurface | typeof UNSPLIT_KEY, label: r.label, usd: (r.cents / 100).toFixed(2) })),
    }
  }
  const used = await spendSurfacesNamed(tx, teammateId, window)
  if (used.size === 0) return null
  for (const r of split.rows) if (r.key !== UNSPLIT_KEY) used.add(r.key as CopilotSurface)
  return {
    mode: 'labels',
    items: COPILOT_SURFACES.filter((s) => used.has(s)).map((s) => ({ surface: s, label: COPILOT_SURFACE_LABELS[s] })),
  }
}
