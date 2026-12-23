import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'
import { emptyPoint, regionOf } from '../../../server/finops/practice-measures'
import { neededDays } from '../../../server/finops/practice-store'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import type { TestDb } from './db'
import { grantReportAccess } from './report-access'
import { REFRESH_DAYS, WIDE_DAYS_KEY, runUsageRollup } from '../../../server/workers/usage-rollup'
import { drainUnitDirty } from '../../../server/usage/usage-unit-daily'
import { M365_COPILOT_SKUS, recomputeSeatUnits } from '../../../server/m365/seats'
import { requestM365Rebuild, writeRestOfDaySql } from '../../../server/m365/people'
import { createCapturingDb, explainAnalyzedText, explainText } from '../volume/harness'
import type { Session } from '../../../server/utils/auth'
import {
  resolveVolumeParams,
  seedVolumeSources,
  type ResolvedVolumeParams,
  type VolumeSeedParams,
  type VolumeSeedTiming,
} from '../../volume/seed'

export interface VolumeUnit {
  id: string
  code: string
  path: string
  regionId: string
}

export interface VolumePerson {
  n: number
  class: 'user' | 'enrolled' | 'provisional' | 'provider'
  teammateId: string
  standinId: string | null
  email: string
  regionId: string
  unitId: string
  unitPath: string
  projectCode: string | null
}

export interface VolumeFixture {
  params: ResolvedVolumeParams
  timings: VolumeSeedTiming[]
  lastUsageDay: string
  tableRows: Record<string, number>
  regions: { id: string; code: string }[]
  largestUnit: VolumeUnit
  midUnit: VolumeUnit
  people: Record<VolumePerson['class'], VolumePerson> & {
    heavy: VolumePerson
    operator?: VolumePerson
    todayHeavy?: VolumePerson
  }
  sessions: {
    platformAdmin: Session
    manager: Session
    unitOwner: Session
    user: Session
    heavy: Session
    operator?: Session
    todayHeavy?: Session
  }
  alertManager?: Session
  assignedPerson?: Session
  assigned?: { assignmentId: string; projectId: string; fromDay: string }
  campaignId?: string
}

// why(invariant): one snapshot row per active person and one per project they spent on in the last usage day, and 90 finished days of history, written in bulk as the worker would, so the FinOps reads are measured at the estate's full size.
export async function seedFinopsSnapshot(t: VolumeTarget): Promise<{ cleanup: () => Promise<void> }> {
  const day = resolveServerClock(new Date()).settledThrough
  await t.client`
    INSERT INTO finops_lever_day
      (day, teammate_id, project_id, spend_usd, r1_low_usd, r1_high_usd, r2_low_usd, r2_high_usd, r9_low_usd, r9_high_usd,
       combined_low_usd, combined_high_usd, practice_levers, prompt_tokens, cache_read_tokens, classified_usd, frontier_usd,
       active_days, day_spends_usd, anomaly_usd)
    SELECT ${day}::date, t.id, NULL, 100 + (n % 400), n % 40, 2 * (n % 40), n % 15, 2 * (n % 15), n % 9, 2 * (n % 9),
           n % 45, 2 * (n % 45), ARRAY['R1', 'R2'], 1000000 + n, 400000 + n, 90 + (n % 300), 60 + (n % 200),
           1 + (n % 20), ARRAY[10, 12, 40]::numeric[], CASE WHEN n % 50 = 0 THEN 40 ELSE 0 END
      FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM teammate WHERE is_active AND NOT provisional) t`
  await t.client`
    INSERT INTO finops_lever_day (day, teammate_id, project_id, spend_usd, r1_low_usd, r1_high_usd, combined_low_usd, combined_high_usd)
    SELECT ${day}::date, u.teammate_id, u.project_id, sum(u.cost_usd), 1, 2, 1, 2
      FROM usage_rollup_daily u
      JOIN finops_lever_day f ON f.day = ${day}::date AND f.teammate_id = u.teammate_id AND f.project_id IS NULL
     WHERE u.project_id IS NOT NULL
       AND u.day = (SELECT max(day) FROM usage_rollup_daily)
     GROUP BY u.teammate_id, u.project_id`
  await t.client`
    INSERT INTO finops_lever_run (day, people, history)
    SELECT d::date, 14000,
           jsonb_build_object('total', 500000, 'regions', (SELECT jsonb_object_agg(r.id::text, 150000) FROM region r))
      FROM generate_series(${day}::date - 89, ${day}::date, interval '1 day') d`
  await t.client.unsafe('ANALYZE finops_lever_day')
  const clock = resolveServerClock(new Date())
  const regions = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region`
  for (const practiceDay of neededDays(clock)) {
    const point = emptyPoint()
    for (const r of regions) Object.assign(regionOf(point, r.id), { people: 4000, spendUsd: 90_000, activeDays: 30_000, classifiedUsd: 80_000, frontierUsd: 50_000, classifiedPeople: 4000 })
    await t.client`INSERT INTO finops_practice_day (day, body) VALUES (${practiceDay}::date, ${JSON.stringify(point)}::jsonb)`
  }
  return {
    cleanup: async () => {
      await t.client`DELETE FROM finops_practice_day`
      await t.client`DELETE FROM finops_lever_day`
      await t.client`DELETE FROM finops_lever_run`
    },
  }
}

// why(invariant): one organisation-wide campaign that started 34 days ago, with no stored result, so the list reads its audience and the page works its result out over every person at the estate's full size; beside it two region, two Business Unit, two project and one reporting-line campaign, none with a stored result, so the list is measured reading many live audiences at once.
export async function seedFinopsCampaign(
  t: VolumeTarget,
  fx: VolumeFixture,
): Promise<{ id: string; cleanup: () => Promise<void> }> {
  const today = resolveServerClock(new Date()).today
  const start = shiftUtcDay(today, -34)
  const decision = shiftUtcDay(start, 90)
  const owner = fx.sessions.platformAdmin.teammateId
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO finops_campaign (name, ask, owner_teammate_id, lever, measure, target_value, target_day,
                                 start_day, decision_day, audience_kind, created_by)
    VALUES ('Volume campaign', 'Route routine work to a cheaper model.', ${owner}::uuid, 'R1', 'frontier-share', 0.4, 60,
            ${start}::date, ${decision}::date, 'organisation', ${owner}::uuid)
    RETURNING id::text AS id`
  await t.client`
    INSERT INTO finops_campaign (name, ask, owner_teammate_id, lever, measure, target_value, target_day, start_day, decision_day,
                                 audience_kind, audience_region_id, audience_unit_id, audience_project_id, audience_group_oid, created_by)
    SELECT 'Volume ' || a.kind || ' campaign ' || a.n, 'Route routine work to a cheaper model.', ${owner}::uuid, 'R1', 'frontier-share',
           0.4, 60, ${start}::date, ${decision}::date, a.kind, a.region_id, a.unit_id, a.project_id, a.group_oid, ${owner}::uuid
      FROM (SELECT 'region' AS kind, row_number() OVER (ORDER BY r.code) AS n, r.id AS region_id, NULL::uuid AS unit_id,
                   NULL::uuid AS project_id, NULL::text AS group_oid
              FROM (SELECT id, code FROM region ORDER BY code LIMIT 2) r
            UNION ALL
            SELECT 'unit', u.n, NULL, u.id, NULL, NULL
              FROM unnest(ARRAY[${fx.largestUnit.id}::uuid, ${fx.midUnit.id}::uuid]) WITH ORDINALITY u(id, n)
            UNION ALL
            SELECT 'project', row_number() OVER (ORDER BY p.code), NULL, NULL, p.id, NULL
              FROM (SELECT id, code FROM project ORDER BY code LIMIT 2) p
            UNION ALL
            SELECT 'group', 1, NULL, NULL, NULL, l.oid
              FROM (SELECT oid FROM reporting_line ORDER BY oid LIMIT 1) l) a`
  await t.client`
    INSERT INTO finops_annotation (day, title, campaign_id, created_by)
    VALUES (${shiftUtcDay(start, 7)}::date, 'Volume note', ${row!.id}::uuid, ${owner}::uuid),
           (${shiftUtcDay(start, 14)}::date, 'Volume note for every campaign', NULL, ${owner}::uuid)`
  return {
    id: row!.id,
    cleanup: async () => {
      await t.client`DELETE FROM finops_annotation`
      await t.client`DELETE FROM finops_campaign_result`
      await t.client`DELETE FROM finops_campaign`
    },
  }
}

export async function seedAlertVolume(t: VolumeTarget, fx: VolumeFixture): Promise<{ manager: Session; cleanup: () => Promise<void> }> {
  const c = t.client
  const [m] = await c<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
    VALUES ('vol-alert-manager', 'alert-manager@volume.test', 'Alert manager', ${fx.largestUnit.regionId}::uuid, ${fx.largestUnit.id}::uuid, 'manager', true, now())
    RETURNING id::text AS id`
  const managerId = m!.id
  await c`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    SELECT p.id, ${managerId}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager'
      FROM project p WHERE p.code LIKE 'VOL-%' ORDER BY p.code LIMIT 50`
  await c`
    INSERT INTO alert_condition (kind, subject_key, region_id, project_id, facts)
    SELECT 'over-budget', 'project:' || p.id || ':vol', p.region_id, p.id,
           jsonb_build_object('line', p.display_name || ' is over its budget', 'href', '/projects/' || p.code)
      FROM project p WHERE p.code LIKE 'VOL-%'`
  const flagIds = (
    await c<{ id: string }[]>`
      INSERT INTO over_emission (teammate_id, region_id, org_unit_id, day, tool, otel_usd, api_usd, over_usd, state, resolved_at)
      SELECT t.id, t.region_id, t.org_unit_id, (now() AT TIME ZONE 'UTC')::date - 2, 'claude-code', 60, 10, 50, 'escalated', now() - interval '1 hour'
        FROM teammate t
       WHERE t.entra_oid LIKE 'vol-oid-%' AND t.is_active AND t.region_id IS NOT NULL
       ORDER BY t.id LIMIT 300
      ON CONFLICT DO NOTHING
      RETURNING id::text AS id`
  ).map((r) => r.id)
  await c`
    INSERT INTO alert_condition (kind, subject_key, region_id, teammate_id, facts)
    SELECT 'over-emission-escalated', 'over-emission:' || oe.id || ':vol', oe.region_id, oe.teammate_id,
           jsonb_build_object('line', 'A usage flag was escalated', 'overEmissionId', oe.id)
      FROM over_emission oe WHERE oe.id = ANY(${flagIds}::uuid[])`
  await c`
    INSERT INTO alert_condition (kind, subject_key, region_id, facts)
    SELECT 'sync-conflict', 'sync-conflict:vol-' || g, ${fx.largestUnit.regionId}::uuid, jsonb_build_object('line', 'Sync conflict ' || g)
      FROM generate_series(1, 300) g`
  await c`
    INSERT INTO alert_condition (kind, subject_key, facts)
    SELECT 'attribution-gap', 'instance:vol-' || g, jsonb_build_object('line', 'A device is behind ' || g)
      FROM generate_series(1, 300) g`
  await c`ANALYZE alert_condition`
  return {
    manager: session('manager', {
      teammateId: managerId,
      email: 'alert-manager@volume.test',
      regionId: fx.largestUnit.regionId,
      orgPath: fx.largestUnit.path,
    }),
    cleanup: async () => {
      await c`DELETE FROM alert_condition WHERE subject_key LIKE '%:vol' OR subject_key LIKE '%:vol-%'`
      await c`DELETE FROM over_emission WHERE id = ANY(${flagIds}::uuid[])`
      await c`DELETE FROM project_assignment WHERE teammate_id = ${managerId}::uuid`
      await c`DELETE FROM teammate WHERE id = ${managerId}::uuid`
    },
  }
}

export interface AssignedVolume {
  assignmentId: string
  projectId: string
  projectCode: string
  fromDay: string
  covered: number
  resolvedPeople: number
  saveMs: number
  rollupRuns: number
  rollupMs: number
  projectUsdBefore: string
  coveredPerson: Session
}

const ASSIGNED_ROLLUP_MAX_RUNS = 10

export async function seedAssignedVolume(
  t: VolumeTarget,
  fx: VolumeFixture,
  request: VolumeTarget['client'],
): Promise<AssignedVolume> {
  const projectCode = fx.people.heavy.projectCode
  if (!projectCode) throw new Error('volume fixture: the heavy person has no project')
  const [p] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code = ${projectCode}`
  if (!p) throw new Error(`volume fixture: project ${projectCode} not found`)
  const projectId = p.id
  const fromDay = new Date(Date.parse(`${fx.params.anchorDay}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10)
  const [before] = await t.client<{ usd: string }[]>`
    SELECT COALESCE(SUM(u.cost_usd), 0)::text AS usd
      FROM v_resolved_usage u
     WHERE u.own_project_id = ${projectId}::uuid AND u.project_id = ${projectId}::uuid
       AND u.ts_event >= (${fromDay}::timestamp AT TIME ZONE 'UTC')`

  await t.client`
    INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)
    ON CONFLICT (key) DO UPDATE SET ai_budget = true`
  const t0 = performance.now()
  const assignmentId = (await request.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day, to_day)
      VALUES ('active', ${fx.sessions.platformAdmin.teammateId}::uuid, ${fromDay}::date, NULL)
      RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${projectId}::uuid, 100)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, org_unit_id) VALUES (${a!.id}::uuid, ${fx.largestUnit.id}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'volume gate')`
    return a!.id
  })) as string
  const saveMs = Math.round(performance.now() - t0)
  for (const table of ['usage_effective', 'usage_assignment_member', 'usage_assignment_claim']) {
    await t.client.unsafe(`ANALYZE ${table}`)
  }

  const worker = createCapturingDb(t.url, { statement_timeout: ROLLUP_STATEMENT_LIMIT_MS })
  let rollupRuns = 0
  const r0 = performance.now()
  try {
    do {
      if (++rollupRuns > ASSIGNED_ROLLUP_MAX_RUNS) {
        throw new Error(`volume fixture: the assignment's rebuild did not finish in ${ASSIGNED_ROLLUP_MAX_RUNS} rollup runs`)
      }
      await runUsageRollup(worker.db as never)
    } while ((await t.client`SELECT 1 FROM usage_rollup_rebuild LIMIT 1`).length > 0)
    let drains = 0
    while ((await drainUnitDirty(worker.db as never)).remaining) {
      if (++drains >= ROLLUP_MAX_PASSES) throw new Error('volume fixture: usage_unit_daily did not finish after the assignment')
    }
  } finally {
    await worker.end()
  }
  const rollupMs = Math.round(performance.now() - r0)
  await t.client.unsafe('ANALYZE usage_rollup_daily')
  await t.client.unsafe('ANALYZE usage_unit_daily')

  const [n] = await t.client<{ covered: string; resolved: string }[]>`
    SELECT (SELECT COUNT(DISTINCT m.teammate_id) FROM usage_assignment_member m
             WHERE m.assignment_id = ${assignmentId}::uuid AND m.to_day IS NULL)::text AS covered,
           (SELECT COUNT(DISTINCT ef.teammate_id) FROM usage_effective ef
             WHERE ef.shares @> jsonb_build_array(jsonb_build_object('p', ${projectId}::uuid)))::text AS resolved`
  const [who] = await t.client<{ id: string; email: string; region_id: string; path: string }[]>`
    SELECT tm.id::text AS id, tm.email, tm.region_id::text AS region_id, ou.path::text AS path
      FROM teammate tm
      JOIN org_unit ou ON ou.id = tm.org_unit_id
     WHERE tm.signed_in_at IS NOT NULL AND tm.is_active AND NOT tm.provisional
       AND tm.id IN (SELECT m.teammate_id FROM usage_assignment_member m WHERE m.assignment_id = ${assignmentId}::uuid)
       AND EXISTS (SELECT 1 FROM unaccounted_usage uu
                    WHERE uu.teammate_id = tm.id AND uu.project_id IS NULL AND uu.day >= ${fromDay}::date)
     ORDER BY tm.id
     LIMIT 1`
  if (!who) throw new Error('volume fixture: nobody the assignment covers has signed in and left usage untagged')
  const out: AssignedVolume = {
    coveredPerson: session('developer', { teammateId: who.id, email: who.email, regionId: who.region_id, orgPath: who.path }),
    assignmentId,
    projectId,
    projectCode,
    fromDay,
    covered: Number(n!.covered),
    resolvedPeople: Number(n!.resolved),
    saveMs,
    rollupRuns,
    rollupMs,
    projectUsdBefore: before!.usd,
  }
  console.warn(`[volume-gate] assigned ${JSON.stringify(out)}`)
  return out
}

export async function setHeavyDefault(
  t: VolumeTarget,
  fx: VolumeFixture,
  fromDay: string,
  on: boolean,
): Promise<{ resolveMs: number; rollupMs: number }> {
  const heavy = fx.people.heavy
  if (!heavy.projectCode) throw new Error('volume fixture: the heavy person has no project')
  const t0 = performance.now()
  await t.client.begin(async (tx) => {
    if (on) {
      const [d] = await tx<{ id: string }[]>`
        INSERT INTO person_default_project (teammate_id, tool, from_day)
        VALUES (${heavy.teammateId}::uuid, '*', ${fromDay}::date)
        RETURNING id::text AS id`
      const shares = await tx`
        INSERT INTO person_default_share (default_id, project_id, pct)
        SELECT ${d!.id}::uuid, pa.project_id, 100
          FROM project_assignment pa
          JOIN project p ON p.id = pa.project_id
         WHERE pa.teammate_id = ${heavy.teammateId}::uuid AND upper_inf(pa.effective)
           AND p.code <> ${heavy.projectCode}
         ORDER BY p.code
         LIMIT 1
        RETURNING project_id`
      if (shares.length !== 1) throw new Error('volume fixture: the heavy person has no second project for a default')
      await tx`SELECT usage_resolve_person(${heavy.teammateId}::uuid, ${'default:' + d!.id}, 'default-changed')`
      const [placed] = await tx<{ n: string }[]>`
        SELECT COUNT(*)::text AS n FROM usage_effective ef, jsonb_array_elements(ef.shares) sh
         WHERE ef.teammate_id = ${heavy.teammateId}::uuid AND sh->>'b' = 'own-default'`
      if (Number(placed!.n) === 0) throw new Error("volume fixture: the heavy person's default placed nothing")
    } else {
      await tx`DELETE FROM person_default_project WHERE teammate_id = ${heavy.teammateId}::uuid`
      await tx`SELECT usage_resolve_person(${heavy.teammateId}::uuid, ${'default-cleared:' + heavy.teammateId}, 'default-changed')`
      const [left] = await tx<{ n: string }[]>`
        SELECT COUNT(*)::text AS n FROM usage_effective ef, jsonb_array_elements(ef.shares) sh
         WHERE ef.teammate_id = ${heavy.teammateId}::uuid AND sh->>'b' = 'own-default'`
      if (Number(left!.n) !== 0) throw new Error("volume fixture: the heavy person's default is still in effect")
    }
  })
  const resolveMs = Math.round(performance.now() - t0)
  await t.client.unsafe('ANALYZE usage_effective')
  const worker = createCapturingDb(t.url, { statement_timeout: ROLLUP_STATEMENT_LIMIT_MS })
  const r0 = performance.now()
  try {
    let runs = 0
    do {
      if (++runs > ASSIGNED_ROLLUP_MAX_RUNS) {
        throw new Error(`volume fixture: the heavy person's default did not settle in ${ASSIGNED_ROLLUP_MAX_RUNS} rollup runs`)
      }
      await runUsageRollup(worker.db as never)
    } while ((await t.client`SELECT 1 FROM usage_rollup_rebuild LIMIT 1`).length > 0)
    let drains = 0
    while ((await drainUnitDirty(worker.db as never)).remaining) {
      if (++drains >= ROLLUP_MAX_PASSES) throw new Error("volume fixture: usage_unit_daily did not finish after the heavy person's default")
    }
  } finally {
    await worker.end()
  }
  const rollupMs = Math.round(performance.now() - r0)
  await t.client.unsafe('ANALYZE usage_rollup_daily')
  console.warn(`[volume-gate] heavy default ${on ? 'on' : 'off'} ${JSON.stringify({ fromDay, resolveMs, rollupMs })}`)
  return { resolveMs, rollupMs }
}

export interface M365Volume {
  personDays: number
  people: number
  userDays: number
  detailFetches: number
  pendingFetches: number
  overrunFetches: number
  sessions: number
  taggedSessions: number
  restRows: number
  policyMembers: number
  seedMs: number
}

export async function seedM365Volume(t: VolumeTarget, fx: VolumeFixture): Promise<M365Volume> {
  const c = t.client
  const r = fx.params
  const anchor = r.anchorDay
  const heavyCode = fx.people.heavy.projectCode
  if (!heavyCode) throw new Error('volume fixture: the heavy person has no project')
  const t0 = performance.now()
  const step = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
    const s0 = performance.now()
    await fn()
    report({ name: `m365: ${name}`, ms: Math.round(performance.now() - s0), rows: null })
  }
  const bulk = <T>(fn: (trx: VolumeTarget['client']) => Promise<T>): Promise<T> =>
    c.begin(async (trx) => {
      await trx.unsafe(`SET LOCAL session_replication_role = 'replica'`)
      return fn(trx as never)
    }) as Promise<T>

  await step('tenant, reads, price', async () => {
    await c`
      INSERT INTO m365_tenant (tenant_id, display_name, connected_at)
      VALUES ('9a1e0000-0000-4000-8000-0000000000e7', 'Volume tenant', now() - interval '90 days')`
    await c`
      INSERT INTO m365_read_status (read, permission, checked_at, last_good_at)
      SELECT x, 'granted', now(), now()
        FROM unnest(ARRAY['service', 'funding', 'balance', 'seat_report', 'people', 'sessions', 'policies', 'policy_groups', 'person_balance']) x`
    await c`
      INSERT INTO m365_price (kind, effective_month, usd_per_unit)
      VALUES ('credit', date_trunc('month', ${r.firstDay}::date)::date, 0.01)`
  })

  await step('person days', () =>
    bulk(
      (trx) => trx`
        INSERT INTO m365_person_day (teammate_id, day, credits, session_count, region_id, org_unit_id, cost_owning_unit_id, pulled_at)
        SELECT p.teammate_id, ${anchor}::date - d, c.credits, 1 + (p.n + d) % 12, p.region_id, p.unit_id, p.cou_id,
               now() - interval '1 hour'
          FROM volume_seed_person p
         CROSS JOIN generate_series(1, ${r.days - 1}::int) d
         CROSS JOIN LATERAL (
           SELECT (CASE WHEN p.heavy AND d % 10 = 3 THEN 8000
                        WHEN p.heavy THEN 40000 + ((p.n * 13 + d * 7) % 10000)
                        WHEN p.n % 50 = 0 THEN 200 + ((p.n * 13 + d * 7) % 480) * 10
                        ELSE 20 + ((p.n * 13 + d * 7) % 480) END)::numeric(20, 4) AS credits
         ) c
         WHERE (p.n % 10 < 7 OR p.heavy)
           AND EXTRACT(ISODOW FROM ${anchor}::date - d) < 6
           AND (p.heavy OR ((p.n * 37 + d * 11) % 100) < 55)`,
    ),
  )

  await step('day ledger, company rows, person map', async () => {
    await c`
      INSERT INTO m365_user_day (day, state, pull_hash, agree_count, people, credits, not_ingested, not_ingested_credits, updated_at)
      SELECT g.day, CASE WHEN g.day > ${anchor}::date - 3 THEN 'provisional' ELSE 'complete' END,
             'vol-' || g.day::text, CASE WHEN g.day > ${anchor}::date - 3 THEN 1 ELSE 2 END,
             COALESCE(a.people, 0), COALESCE(a.credits, 0), 0, 0, now()
        FROM (SELECT ${anchor}::date - k AS day FROM generate_series(1, ${r.days - 1}::int) k) g
        LEFT JOIN (SELECT day, count(*)::int AS people, sum(credits) AS credits FROM m365_person_day GROUP BY day) a ON a.day = g.day`
    await c`
      INSERT INTO m365_service_day (day, state, pull_hash, agree_count)
      SELECT day, state, pull_hash, agree_count FROM m365_user_day`
    await c`
      INSERT INTO m365_service_usage (day, service_id, credits)
      SELECT u.day, s.id, round(u.credits * s.share, 4)
        FROM m365_user_day u CROSS JOIN (VALUES ('copilot-chat', 0.6), ('copilot-agents', 0.4)) AS s(id, share)
       WHERE u.credits > 0`
    await c`
      INSERT INTO m365_funding_month (month, funding_class, credits)
      SELECT date_trunc('month', day)::date, 'prepaid', sum(credits) FROM m365_user_day GROUP BY 1`
    await c`
      INSERT INTO m365_person_map (ms_user_id, teammate_id)
      SELECT 'ms-' || p.n, p.teammate_id FROM volume_seed_person p WHERE p.n % 10 < 7 OR p.heavy`
  })

  await step('detail fetches and sessions', async () => {
    await c`
      INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, overrun, services, detail_hash, fetched_at)
      SELECT pd.teammate_id, pd.day, x.state, pd.credits, ARRAY['ms-' || p.n],
             (p.heavy AND (${anchor}::date - pd.day) % 10 = 3),
             CASE WHEN x.state = 'done' THEN jsonb_build_object('copilot-chat', round(pd.credits * 0.6, 4), 'copilot-agents', round(pd.credits * 0.4, 4)) END,
             CASE WHEN x.state = 'done' THEN 'vol' END,
             CASE WHEN x.state = 'done' THEN now() - interval '1 hour' END
        FROM m365_person_day pd
        JOIN volume_seed_person p ON p.teammate_id = pd.teammate_id
        JOIN teammate t ON t.id = pd.teammate_id
       -- Pending: the last two days before the newest seeded day, not before the anchor. Usage
       -- is seeded on weekdays only, so on a Monday anchor the two days before it are a weekend
       -- with nothing to fetch, and the estate held no pending fetch at all.
       CROSS JOIN (SELECT max(day) AS last_day FROM m365_person_day) md
       CROSS JOIN LATERAL (SELECT CASE WHEN pd.day >= md.last_day - 2 AND NOT p.heavy THEN 'pending' ELSE 'done' END AS state) x
       WHERE pd.credits >= 2500 AND (t.signed_in_at IS NOT NULL OR t.device_confirmed_at IS NOT NULL)`
    await bulk(
      (trx) => trx`
        INSERT INTO m365_session (teammate_id, day, ms_row_id, source_session_id, credits, first_at, last_at,
                                  project_id, project_basis, tagged_at, tagged_by, updated_at)
        SELECT f.teammate_id, f.day,
               'vol-ses-' || p.n || '-' || to_char(f.day, 'YYYYMMDD') || '-' || k,
               'vol-src-' || p.n || '-' || to_char(f.day, 'YYYYMMDD') || '-' || k,
               CASE WHEN p.heavy THEN 2500 + (k * 97 + p.n) % 1500 ELSE 2500 END,
               (f.day::timestamp AT TIME ZONE 'UTC') + make_interval(hours => 8 + k % 9, mins => (p.n * 7 + k) % 60),
               (f.day::timestamp AT TIME ZONE 'UTC') + make_interval(hours => 8 + k % 9, mins => (p.n * 7 + k) % 60 + 40),
               x.project_id,
               CASE WHEN x.project_id IS NOT NULL THEN 'person-tag' END,
               CASE WHEN x.project_id IS NOT NULL THEN now() - interval '30 minutes' END,
               CASE WHEN x.project_id IS NOT NULL THEN f.teammate_id END,
               now() - interval '1 hour'
          FROM m365_detail_fetch f
          JOIN volume_seed_person p ON p.teammate_id = f.teammate_id
         CROSS JOIN LATERAL generate_series(1, CASE WHEN p.heavy THEN 10 ELSE 1 END) k
         CROSS JOIN LATERAL (
           SELECT CASE WHEN p.heavy THEN
                         CASE k % 3 WHEN 0 THEN NULL
                                    WHEN 1 THEN (SELECT pr.id FROM project pr WHERE pr.code = ${heavyCode}::text)
                                    ELSE p.projects[1 + k % cardinality(p.projects)] END
                       WHEN (p.n + (${anchor}::date - f.day)) % 3 = 0 THEN NULL
                       ELSE p.project_id END AS project_id
         ) x
         WHERE f.state = 'done'`,
    )
  })

  await step('rest of day (the product writer)', async () => {
    await drizzle(c).execute(writeRestOfDaySql(sql`SELECT teammate_id, day FROM m365_person_day`))
  })

  await step('policies', async () => {
    await c`
      INSERT INTO m365_policy (id, kind, display_name, status, period_limit, per_user_limit, read_at) VALUES
        ('vol-policy-all', 'all-users', 'Everyone', 'active', NULL, 10000, now()),
        ('vol-policy-pilot', 'selected-groups', 'Pilot group', 'active', NULL, 2000, now())`
    await c`
      INSERT INTO m365_policy_service (policy_id, service_id, enabled) VALUES
        ('vol-policy-all', 'copilot-chat', true), ('vol-policy-all', 'copilot-agents', true),
        ('vol-policy-pilot', 'copilot-chat', true), ('vol-policy-pilot', 'copilot-agents', false)`
    await c`
      INSERT INTO m365_policy_member (policy_id, teammate_id)
      SELECT 'vol-policy-pilot', p.teammate_id FROM volume_seed_person p WHERE p.n % 9 = 0`
    await c`
      INSERT INTO m365_policy_read (key, policies, groups, read_at) VALUES ('policy', 'ok', 'ok', now())
      ON CONFLICT (key) DO UPDATE SET policies = 'ok', groups = 'ok', read_at = now()`
    await c`
      INSERT INTO m365_balance_cache (teammate_id, read_at, outcome, payload)
      VALUES (${fx.people.heavy.teammateId}::uuid, now(), 'ok',
              ${JSON.stringify([
                { serviceId: 'copilot-chat', configuredPerUserLimit: 10000, consumedQuantity: 4000, remainingQuantity: 6000, isConsumptionAllowed: true },
                { serviceId: 'copilot-agents', configuredPerUserLimit: 10000, consumedQuantity: 1000, remainingQuantity: 9000, isConsumptionAllowed: true },
              ])}::jsonb)`
  })

  // why(perf): the two Microsoft downloads list people only with seats and funded projects; without them the gate measures an empty export.
  await step('seats and funded projects', async () => {
    await c`
      UPDATE directory_roster r
         SET upn = 'vol-upn-' || p.n, mail = 'vol-' || p.n || '@volume.test',
             assigned_sku_ids = ARRAY[${M365_COPILOT_SKUS[0]!}]::text[]
        FROM volume_seed_person p
       WHERE r.oid = 'vol-oid-' || p.n AND p.n % 3 = 0`
    await c`
      INSERT INTO m365_seat_read (singleton, read_at, report_refresh_date, rows, names_hidden, active_28d, licences_read_at)
      VALUES (true, now(), ${anchor}::date - 1, 0, false, 0, now())`
    await c`
      INSERT INTO m365_seat_activity (upn, last_activity_date, report_refresh_date)
      SELECT 'vol-upn-' || p.n, CASE WHEN p.n % 6 = 0 THEN NULL ELSE ${anchor}::date - 1 - (p.n % 5) END, ${anchor}::date - 1
        FROM volume_seed_person p WHERE p.n % 3 = 0`
    await recomputeSeatUnits(drizzle(c) as never, false)
    await c`
      WITH ev AS (
        INSERT INTO audit_event (event_type, actor_system, payload)
        VALUES ('volume-gate-m365-budget-seed', 'volume-gate', '{}'::jsonb)
        RETURNING id
      )
      INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
      SELECT 'project', q.project_id, 1000000000, tstzrange('2020-01-01T00:00:00Z'::timestamptz, NULL::timestamptz), 'baseline', ev.id
        FROM ev,
             (SELECT DISTINCT unnest(p.projects) AS project_id FROM volume_seed_person p
               WHERE p.heavy OR p.n % 50 = 0) q
       WHERE NOT EXISTS (SELECT 1 FROM allocation a WHERE a.scope_type = 'project' AND a.scope_id = q.project_id)`
  })

  await step('statistics', async () => {
    await c.unsafe(
      'ANALYZE m365_seat_activity, m365_person_day, m365_user_day, m365_detail_fetch, m365_session, m365_person_map, m365_policy_member, unaccounted_usage',
    )
  })

  const [n] = await c<Record<string, string>[]>`
    SELECT (SELECT count(*) FROM m365_person_day)::text AS person_days,
           (SELECT count(DISTINCT teammate_id) FROM m365_person_day)::text AS people,
           (SELECT count(*) FROM m365_user_day)::text AS user_days,
           (SELECT count(*) FROM m365_detail_fetch)::text AS fetches,
           (SELECT count(*) FROM m365_detail_fetch WHERE state = 'pending')::text AS pending,
           (SELECT count(*) FROM m365_detail_fetch WHERE overrun)::text AS overrun,
           (SELECT count(*) FROM m365_session)::text AS sessions,
           (SELECT count(*) FROM m365_session WHERE project_id IS NOT NULL)::text AS tagged,
           (SELECT count(*) FROM unaccounted_usage WHERE tool = 'm365-copilot')::text AS rest,
           (SELECT count(*) FROM m365_policy_member)::text AS members`
  const out: M365Volume = {
    personDays: Number(n!.person_days),
    people: Number(n!.people),
    userDays: Number(n!.user_days),
    detailFetches: Number(n!.fetches),
    pendingFetches: Number(n!.pending),
    overrunFetches: Number(n!.overrun),
    sessions: Number(n!.sessions),
    taggedSessions: Number(n!.tagged),
    restRows: Number(n!.rest),
    policyMembers: Number(n!.members),
    seedMs: Math.round(performance.now() - t0),
  }
  console.warn(`[volume-gate] m365 seeded ${JSON.stringify(out)}`)
  return out
}

export async function setM365Switch(t: VolumeTarget, on: boolean): Promise<void> {
  await t.client`
    INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', ${on}, false)
    ON CONFLICT (key) DO UPDATE SET m365_copilot = ${on}`
}

export async function rebuildM365Rollup(
  t: VolumeTarget,
  maxRuns = 10,
): Promise<{ runs: number; ms: number; personDays: number }> {
  const worker = createCapturingDb(t.url, { statement_timeout: ROLLUP_STATEMENT_LIMIT_MS })
  const t0 = performance.now()
  let runs = 0
  try {
    const asked = await requestM365Rebuild(worker.db as never, 'volume gate: Microsoft 365 switched on')
    do {
      if (++runs > maxRuns) throw new Error(`volume fixture: the Microsoft rebuild did not finish in ${maxRuns} rollup runs`)
      worker.drain()
      try {
        await runUsageRollup(worker.db as never)
      } catch (err) {
        const sent = worker.drain()
        const last = sent[sent.length - 1]
        console.warn(`[volume-gate] Microsoft rebuild run ${runs} failed after ${sent.length} statements: ${(err as Error).message}`)
        if (last) console.warn(`[volume-gate] plan (the statement that failed)\n${await explainText(t.client, last)}`)
        if (last) console.warn(`[volume-gate] analyzed plan (rolled back)\n${await explainAnalyzedText(t.client, last, 240_000)}`)
        throw err
      }
    } while ((await t.client`SELECT 1 FROM usage_rollup_rebuild LIMIT 1`).length > 0)
    let drains = 0
    while ((await drainUnitDirty(worker.db as never)).remaining) {
      if (++drains >= ROLLUP_MAX_PASSES) throw new Error('volume fixture: usage_unit_daily did not finish after the Microsoft rebuild')
    }
    await t.client.unsafe('ANALYZE usage_rollup_daily')
    await t.client.unsafe('ANALYZE usage_unit_daily')
    return { runs, ms: Math.round(performance.now() - t0), personDays: asked.personDays }
  } finally {
    await worker.end()
  }
}

const SEED_DEADLINE_MS = 9.5 * 60_000
const ROLLUP_MAX_PASSES = 20
const ROLLUP_STATEMENT_LIMIT_MS = 100_000

function report(timing: VolumeSeedTiming): void {
  console.warn(`[volume-gate] seed ${JSON.stringify(timing)}`)
}

async function timed<T>(timings: VolumeSeedTiming[], name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now()
  const out = await fn()
  const timing = { name, ms: Math.round(performance.now() - t0), rows: null }
  timings.push(timing)
  report(timing)
  return out
}

export async function volumeAnchorDay(t: VolumeTarget): Promise<string> {
  const [row] = await t.client<{ day: string }[]>`SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS day`
  return row!.day
}

async function buildVolumeRollup(
  t: VolumeTarget,
  r: ResolvedVolumeParams,
  timings: VolumeSeedTiming[],
  startedAt: number,
  limits: Required<Omit<SeedVolumeOptions, 'skipConstraintTriggers'>>,
): Promise<void> {
  const worker = createCapturingDb(t.url, { statement_timeout: limits.statementLimitMs })
  try {
    let complete = false
    for (let pass = 1; pass <= limits.maxRollupPasses && !complete; pass++) {
      const elapsed = performance.now() - startedAt
      if (elapsed > limits.deadlineMs) {
        throw new Error(
          `volume fixture: seeding passed ${Math.round(limits.deadlineMs / 1000)} s before usage rollup run ${pass} ` +
            `(${Math.round(elapsed / 1000)} s so far); steps: ${JSON.stringify(timings)}`,
        )
      }
      worker.drain()
      try {
        complete = await timed(timings, `usage rollup, run ${pass}`, async () => {
          const run = await runUsageRollup(worker.db as never)
          return run.backfillComplete
        })
      } catch (err) {
        const sent = worker.drain()
        const last = sent[sent.length - 1]
        console.warn(
          `[volume-gate] rollup run ${pass} failed after ${sent.length} statements: ${(err as Error).message}`,
        )
        if (last) console.warn(`[volume-gate] plan (the statement that failed)\n${await explainText(t.client, last)}`)
        throw err
      }
    }
    if (!complete) {
      throw new Error(`volume fixture: the usage rollup backfill did not complete in ${limits.maxRollupPasses} runs`)
    }
    let unitPasses = 0
    while (
      await timed(timings, `usage per unit, drain ${++unitPasses}`, async () =>
        (await drainUnitDirty(worker.db as never)).remaining,
      )
    ) {
      if (unitPasses >= limits.maxRollupPasses) {
        throw new Error(`volume fixture: usage_unit_daily did not finish in ${limits.maxRollupPasses} drains`)
      }
    }
  } finally {
    await worker.end()
  }
  await t.client`
    INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'wide-through', ${r.anchorDay}), ('usage-rollup', ${WIDE_DAYS_KEY}, ${String(REFRESH_DAYS)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`
  await t.client`
    INSERT INTO worker_run (worker_name, status, started_at, finished_at)
    VALUES ('usage-rollup', 'success', now(), now())`
  await t.client.unsafe('ANALYZE usage_rollup_daily')
  await t.client.unsafe('ANALYZE usage_unit_daily')
}

export interface UsageViewDayCost {
  day: string
  ms: number
  sessionRows: number
  subplanRows: number
}

interface MeasuredNode {
  'Node Type': string
  'Relation Name'?: string
  'Parent Relationship'?: string
  'Actual Rows'?: number
  'Actual Loops'?: number
  Plans?: MeasuredNode[]
}

export async function measureUsageViewDay(t: TestDb, day: string): Promise<UsageViewDayCost> {
  const rows = await t.client.unsafe(`
    EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT COUNT(*) AS rows, COALESCE(SUM(u.cost_usd), 0) AS usd
      FROM v_complete_usage u
     WHERE u.ts_event >= ('${day}'::timestamp AT TIME ZONE 'UTC')
       AND u.ts_event < (('${day}'::date + 1)::timestamp AT TIME ZONE 'UTC')`)
  const plan = (rows[0] as Record<string, unknown>)['QUERY PLAN'] as {
    Plan: MeasuredNode
    'Execution Time': number
  }[]
  let sessionRows = 0
  let subplanRows = 0
  const walk = (n: MeasuredNode, inSubplan: boolean): void => {
    const here = inSubplan || n['Parent Relationship'] === 'SubPlan'
    const visited = (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1)
    if (here && n['Relation Name']) subplanRows += visited
    if (!here && n['Relation Name']?.startsWith('attribution_record')) sessionRows += visited
    for (const child of n.Plans ?? []) walk(child, here)
  }
  walk(plan[0]!.Plan, false)
  return { day, ms: Math.round(plan[0]!['Execution Time']), sessionRows, subplanRows }
}

const COUNTED_TABLES = [
  'teammate',
  'org_unit',
  'project',
  'instance_attestation',
  'attribution_record',
  'actual_spend',
  'provider_usage_fact',
  'reconciliation_record',
  'unaccounted_usage',
  'unaccounted_usage_model',
  'usage_rollup_daily',
  'usage_unit_daily',
] as const

async function countTables(t: VolumeTarget): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const table of COUNTED_TABLES) {
    const [row] = await t.client.unsafe<{ n: string }[]>(`SELECT COUNT(*)::text AS n FROM ${table}`)
    out[table] = Number(row!.n)
  }
  return out
}

async function loadUnit(t: VolumeTarget, code: string): Promise<VolumeUnit> {
  const [u] = await t.client<{ id: string; code: string; path: string; region_id: string }[]>`
    SELECT id::text AS id, code, path::text AS path, region_id::text AS region_id
      FROM org_unit WHERE code = ${code}`
  if (!u) throw new Error(`volume fixture: unit ${code} not found`)
  return { id: u.id, code: u.code, path: u.path, regionId: u.region_id }
}

async function loadPerson(
  t: VolumeTarget,
  cls: VolumePerson['class'],
  pick: 'ordinary' | 'heavy' | 'operator' | 'today',
): Promise<VolumePerson> {
  const rows = await t.client<
    {
      n: number
      class: VolumePerson['class']
      teammate_id: string
      standin_id: string | null
      email: string
      region_id: string
      unit_id: string
      unit_path: string
      project_code: string | null
    }[]
  >`
    SELECT p.n, p.class, p.teammate_id::text AS teammate_id, p.standin_id::text AS standin_id,
           tm.email, p.region_id::text AS region_id, p.unit_id::text AS unit_id,
           u.path::text AS unit_path, pr.code AS project_code
      FROM volume_seed_person p
      JOIN teammate tm ON tm.id = p.teammate_id
      JOIN org_unit u ON u.id = p.unit_id
      LEFT JOIN project pr ON pr.id = p.project_id
     WHERE p.class = ${cls} AND p.heavy = (${pick} <> 'ordinary') AND p.operator = (${pick} = 'operator')
       AND p.today_heavy = (${pick} = 'today')
       -- The operator is named by the seed (the last heavy person), so it is taken
       -- whatever its n; the other picks skip every fiftieth person as before.
       AND (${pick} = 'operator' OR p.n % 50 <> 0)
     ORDER BY p.n
     LIMIT 1`
  const p = rows[0]
  if (!p) throw new Error(`volume fixture: no person of kind ${cls}`)
  return {
    n: p.n,
    class: p.class,
    teammateId: p.teammate_id,
    standinId: p.standin_id,
    email: p.email,
    regionId: p.region_id,
    unitId: p.unit_id,
    unitPath: p.unit_path,
    projectCode: p.project_code,
  }
}

function session(role: string, who: { teammateId: string; email: string; regionId: string; orgPath: string }): Session {
  return {
    teammateId: who.teammateId,
    email: who.email,
    displayName: who.email,
    role,
    regionId: who.regionId,
    orgPath: who.orgPath,
    issuedAt: new Date().toISOString(),
  } as unknown as Session
}

async function seedCallers(
  t: VolumeTarget,
  largest: VolumeUnit,
  mid: VolumeUnit,
): Promise<{ platformAdmin: Session; manager: Session; unitOwner: Session }> {
  const mk = async (email: string, role: string): Promise<string> => {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
      VALUES (${'vol-caller-' + email}, ${email}, ${email}, ${largest.regionId}::uuid, ${largest.id}::uuid, ${role}, true, now())
      RETURNING id::text AS id`
    return row!.id
  }
  const adminId = await mk('platform-admin@volume.test', 'platform-admin')
  const managerId = await mk('manager@volume.test', 'manager')
  // why(invariant): a person who owns two units opens the Business Unit page with cards; the platform admin owns none, so the route behind the cards answers empty for them.
  const ownerId = await mk('unit-owner@volume.test', 'developer')
  for (const unit of [largest, mid]) {
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.id}::uuid, ${ownerId}::uuid)`
  }
  await grantReportAccess(t.client, adminId)
  return {
    unitOwner: session('developer', {
      teammateId: ownerId,
      email: 'unit-owner@volume.test',
      regionId: largest.regionId,
      orgPath: largest.path,
    }),
    platformAdmin: session('platform-admin', {
      teammateId: adminId,
      email: 'platform-admin@volume.test',
      regionId: largest.regionId,
      orgPath: largest.path,
    }),
    manager: session('manager', {
      teammateId: managerId,
      email: 'manager@volume.test',
      regionId: largest.regionId,
      orgPath: largest.path,
    }),
  }
}

export type VolumeTarget = Pick<TestDb, 'client' | 'url'>

export interface SeedVolumeOptions {
  skipConstraintTriggers?: boolean
  deadlineMs?: number
  maxRollupPasses?: number
  statementLimitMs?: number
  anchorDay?: string
}

export async function seedVolume(
  t: VolumeTarget,
  size: Omit<VolumeSeedParams, 'anchorDay'>,
  opts: SeedVolumeOptions = {},
): Promise<VolumeFixture> {
  const params: VolumeSeedParams = { ...size, anchorDay: opts.anchorDay ?? (await volumeAnchorDay(t)) }
  const r = resolveVolumeParams(params)
  const startedAt = performance.now()
  const timings = await seedVolumeSources(t.client, params, {
    onStep: report,
    skipConstraintTriggers: opts.skipConstraintTriggers ?? true,
    deferIndexes: opts.skipConstraintTriggers ?? true,
  })
  await buildVolumeRollup(t, r, timings, startedAt, {
    deadlineMs: opts.deadlineMs ?? SEED_DEADLINE_MS,
    maxRollupPasses: opts.maxRollupPasses ?? ROLLUP_MAX_PASSES,
    statementLimitMs: opts.statementLimitMs ?? ROLLUP_STATEMENT_LIMIT_MS,
  })

  const regions = [
    ...(await t.client<{ id: string; code: string }[]>`
      SELECT id::text AS id, code FROM region WHERE code LIKE 'vol-r%' ORDER BY code`),
  ]
  const largestUnit = await loadUnit(t, 'vol-bu-001')
  const midUnit = await loadUnit(t, `vol-bu-${String(Math.ceil(r.businessUnits / 2)).padStart(3, '0')}`)
  const people = {
    user: await loadPerson(t, 'user', 'ordinary'),
    heavy: await loadPerson(t, 'user', 'heavy'),
    enrolled: await loadPerson(t, 'enrolled', 'ordinary'),
    provisional: await loadPerson(t, 'provisional', 'ordinary'),
    provider: await loadPerson(t, 'provider', 'ordinary'),
    operator: r.operatorRows > 0 ? await loadPerson(t, 'user', 'operator') : undefined,
    todayHeavy: r.todayHeavyRows > 0 ? await loadPerson(t, 'user', 'today') : undefined,
  }
  const callers = await seedCallers(t, largestUnit, midUnit)
  await t.client.unsafe('ANALYZE teammate, report_access_grant')
  const [lastUsage] = await t.client<{ day: string }[]>`SELECT MAX(day)::text AS day FROM unaccounted_usage`
  return {
    params: r,
    timings,
    lastUsageDay: lastUsage!.day,
    tableRows: await countTables(t),
    regions,
    largestUnit,
    midUnit,
    people,
    sessions: {
      ...callers,
      user: session('developer', {
        teammateId: people.user.teammateId,
        email: people.user.email,
        regionId: people.user.regionId,
        orgPath: people.user.unitPath,
      }),
      heavy: session('developer', {
        teammateId: people.heavy.teammateId,
        email: people.heavy.email,
        regionId: people.heavy.regionId,
        orgPath: people.heavy.unitPath,
      }),
      operator: people.operator
        ? session('developer', {
            teammateId: people.operator.teammateId,
            email: people.operator.email,
            regionId: people.operator.regionId,
            orgPath: people.operator.unitPath,
          })
        : undefined,
      todayHeavy: people.todayHeavy
        ? session('developer', {
            teammateId: people.todayHeavy.teammateId,
            email: people.todayHeavy.email,
            regionId: people.todayHeavy.regionId,
            orgPath: people.todayHeavy.unitPath,
          })
        : undefined,
    },
  }
}
