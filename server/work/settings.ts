import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { resolveGovernanceSettings } from '../utils/governance-settings'
import {
  DETECTION_ON_FROM_KEY,
  OPT_IN_WORK_SOURCES,
  WORK_SOURCE_SWITCH_KEYS,
  type OptInWorkSource,
  type SetWorkNotApplied,
  type WorkSource,
  type WorkSourcePreferenceBody,
  type WorkSourceSettings,
} from '../../shared/work/stretch'
import type { ClassificationRuleWire } from '../../shared/classification/rules'
import { loadActivityVocabulary, matchActivityVocabulary, type ActivityVocabulary } from '../utils/activity-vocabulary'
import { loadUseCasesByActivity, matchUseCase } from './vocabulary'

type Exec = PostgresJsDatabase<Record<string, unknown>>

export interface WorkSettingsResponse extends WorkSourceSettings {
  rules: ClassificationRuleWire[]
}

export function onFromIso(epochSeconds: number): string | null {
  return epochSeconds > 0 ? new Date(epochSeconds * 1000).toISOString() : null
}

// why(invariant): the detection switch is on only from its date: "on from" is the grace an existing install's admins get to keep it off.
export function detectionOrgOn(switchValue: number, onFromSeconds: number, now: Date): boolean {
  return switchValue === 1 && now.getTime() >= onFromSeconds * 1000
}

// why(invariant): the organisation switch is authoritative: a region can turn detection off for itself, never on while the platform switch is off, so an admin's "keep off" holds in every region.
export async function detectionSwitchFor(
  exec: Exec,
  regionId: string | null,
): Promise<{ switchValue: number; onFromSeconds: number }> {
  return detectionSwitchOf(await exec.execute<DetectionSwitchRow>(sql`
    SELECT key, scope_type, value_numeric::text AS value
      FROM governance_setting
     WHERE key IN (${WORK_SOURCE_SWITCH_KEYS.detection}, ${DETECTION_ON_FROM_KEY})
       AND (scope_type = 'platform' OR (scope_type = 'region' AND scope_id = ${regionId}::uuid))
  `))
}

// why(perf): the same switch read keyed on the person, so a reader that knows only the teammate needs no separate region lookup first.
export async function detectionSwitchForTeammate(
  exec: Exec,
  teammateId: string,
): Promise<{ switchValue: number; onFromSeconds: number }> {
  return detectionSwitchOf(await exec.execute<DetectionSwitchRow>(detectionSwitchRowsSql(teammateId)))
}

export function detectionSwitchRowsSql(teammateId: string): SQL {
  return sql`
    SELECT key, scope_type, value_numeric::text AS value
      FROM governance_setting
     WHERE key IN (${WORK_SOURCE_SWITCH_KEYS.detection}, ${DETECTION_ON_FROM_KEY})
       AND (scope_type = 'platform'
            OR (scope_type = 'region' AND scope_id = (SELECT region_id FROM teammate WHERE id = ${teammateId}::uuid)))
  `
}

export interface DetectionSwitchRow extends Record<string, unknown> {
  key: string
  scope_type: string
  value: string
}

export function detectionSwitchOf(rows: Iterable<DetectionSwitchRow>): { switchValue: number; onFromSeconds: number } {
  const pick = (key: string, scope: string) => {
    const r = [...rows].find((x) => x.key === key && x.scope_type === scope)
    return r ? Number(r.value) : null
  }
  const platform = pick(WORK_SOURCE_SWITCH_KEYS.detection, 'platform') ?? 0
  const region = pick(WORK_SOURCE_SWITCH_KEYS.detection, 'region')
  return {
    switchValue: region === null ? platform : Math.min(platform, region),
    onFromSeconds: pick(DETECTION_ON_FROM_KEY, 'platform') ?? 0,
  }
}

export async function workSourceSettings(
  exec: Exec,
  teammateId: string,
  regionId: string,
  now: Date = new Date(),
): Promise<WorkSourceSettings> {
  const switches = await resolveGovernanceSettings(
    exec,
    [...Object.values(WORK_SOURCE_SWITCH_KEYS), DETECTION_ON_FROM_KEY],
    regionId,
  )
  const [pref] = await exec.execute<{ assistant_off: boolean; detection_off: boolean }>(sql`
    SELECT assistant_off, detection_off FROM work_source_preference WHERE teammate_id = ${teammateId}::uuid
  `)
  const detectionSwitch = await detectionSwitchFor(exec, regionId)
  const onFromSeconds = detectionSwitch.onFromSeconds
  const one = (s: OptInWorkSource) => {
    const org_on =
      s === 'detection'
        ? detectionOrgOn(detectionSwitch.switchValue, onFromSeconds, now)
        : switches[WORK_SOURCE_SWITCH_KEYS[s]] === 1
    const opted_out = s === 'assistant' ? (pref?.assistant_off ?? false) : (pref?.detection_off ?? false)
    return { org_on, opted_out, effective: org_on && !opted_out }
  }
  const [assistant, detection] = OPT_IN_WORK_SOURCES.map(one) as [
    WorkSourceSettings['assistant'],
    Omit<WorkSourceSettings['detection'], 'on_from'>,
  ]
  return { assistant, detection: { ...detection, on_from: onFromIso(onFromSeconds) } }
}

export async function loadOrganisationRules(exec: Exec): Promise<ClassificationRuleWire[]> {
  const rows = await exec.execute<ClassificationRuleWire>(sql`
    SELECT field, match_type, pattern, activity, use_case
      FROM classification_rule
     ORDER BY sort_order, created_at, id
  `)
  return [...rows].map((r) => ({
    field: r.field,
    match_type: r.match_type,
    pattern: r.pattern,
    activity: r.activity,
    use_case: r.use_case,
  }))
}

// why(invariant): the plugin takes its rules with its settings, and only while the organisation switch is on, so a switched-off organisation hands a stale cache nothing to classify with.
export async function workSettingsResponse(
  exec: Exec,
  teammateId: string,
  regionId: string,
  now: Date = new Date(),
): Promise<WorkSettingsResponse> {
  const settings = await workSourceSettings(exec, teammateId, regionId, now)
  if (!settings.detection.org_on) return { ...settings, rules: [] }
  const [rules, vocab, useCases] = await Promise.all([
    loadOrganisationRules(exec),
    loadActivityVocabulary(exec, regionId),
    loadUseCasesByActivity(exec, regionId),
  ])
  return { ...settings, rules: rulesForRegion(rules, vocab, useCases) }
}

// why(invariant): the rules are the organisation's, but activities and use cases may belong to one region; a rule whose labels the caller's region does not have is left out for that region, so its work falls to the defaults instead of a label the work route would refuse.
export function rulesForRegion(
  rules: ClassificationRuleWire[],
  vocab: ActivityVocabulary,
  useCases: ReadonlyMap<string, string[]>,
): ClassificationRuleWire[] {
  return rules.filter((r) => {
    const activity = matchActivityVocabulary(vocab, r.activity)
    if (!activity) return false
    return r.use_case == null || matchUseCase(useCases.get(activity.toLowerCase()) ?? [], r.use_case) !== null
  })
}

export function sourceRefusal(settings: WorkSourceSettings, source: WorkSource): SetWorkNotApplied | null {
  if (source !== 'assistant' && source !== 'detection') return null
  const s = settings[source]
  if (!s.org_on) return 'source-off'
  return s.opted_out ? 'opted-out' : null
}

export async function setWorkSourcePreference(
  tx: Exec,
  teammateId: string,
  body: WorkSourcePreferenceBody,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO work_source_preference (teammate_id, assistant_off, detection_off)
    VALUES (${teammateId}::uuid, ${body.assistant_off ?? false}, ${body.detection_off ?? false})
    ON CONFLICT (teammate_id) DO UPDATE SET
      assistant_off = COALESCE(${body.assistant_off ?? null}::boolean, work_source_preference.assistant_off),
      detection_off = COALESCE(${body.detection_off ?? null}::boolean, work_source_preference.detection_off),
      updated_at = now()
  `)
}
