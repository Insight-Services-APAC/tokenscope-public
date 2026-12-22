import type postgres from 'postgres'

export interface VolumeSeedParams {
  people: number
  days: number
  anchorDay: string
  dayOffset?: number
  signedInPeople: number
  enrolledPeople: number
  provisionalShare: number
  regions: number
  businessUnits: number
  projects: number
  sessionRowsPerDay: number
  heavyPeople: number
  heavySessionsPerDay: number
  heavyDevices: number
  heavyProjects: number
  operatorRowsPerDay?: number
  todayHeavyRows?: number
  todayHeavyPastDays?: number
  weekends?: VolumeWeekends
  // why(invariant): people work on several projects a day. Default 1 (one project each, the gate's shape). From 2 on, a person who is not heavy has 2 + n % (value - 1) projects, all in their own Business Unit.
  projectsPerPerson?: number
  usdScale?: number
  // why(invariant): per-person dollars, for a company whose people are not alike. Each is a SQL expression over the person number `n` (a CASE on it), the multiplier on the day's base amount: `claude` for Claude (usage, provider days and the rest of the day), `copilot` for GitHub Copilot. Given, the 10x of every fiftieth and heavy person and usdScale are not applied, and a day's base is between 2 and 4 (not 0.5 and 5.5), so a person's month holds near its factor: the expressions say it all. Default none: the gate's own amounts.
  usdFactors?: { claude: string; copilot: string }
  // why(invariant): every person with no device has Claude, on the chat app. Default false: six in ten, half of them on Claude Code with no device, as the gate expects.
  everyoneHasClaude?: boolean
  // why(invariant): the share of sessions with no project falls as the plugin rolls out. Default none: seven in ten tagged on every day, as the gate expects. Days on or before fromDay are untaggedFromPct untagged, days on or after toDay untaggedToPct, linear between.
  untaggedRamp?: UntaggedRamp
}

export interface UntaggedRamp {
  fromDay: string
  toDay: string
  untaggedFromPct: number
  untaggedToPct: number
}

// why(invariant): 'calendar' leaves Saturdays and Sundays idle, as real use is (the demo and perf runs, whose charts people read). 'anchor' leaves idle the 5th and 6th days before the anchor, so the anchor and the days before it have the same week shape on any run date: the gate anchors on today, and with calendar weekends a Sunday run had no usage on its last day and the activity read widened once more than on a weekday.
export type VolumeWeekends = 'calendar' | 'anchor'

// why(perf): issue 814. On dev one account writes about 3,000 attribution rows an hour, about 70,000 in a UTC day across two instances, and /api/v1/me/usage database time grew from 1.1 s at 01:00Z to 5.2 s at 20:25Z with it. The gate's other people write at most 10,000 rows a day, spread over 90 days, so it could not see the cost of a busy live day.
export const TODAY_HEAVY_ROWS = 70_000
// why(perf): the person who carries the heavy live day. Heavy person 2 has several devices and many projects, and (2 * 31 + 0 * 17) % 100 = 62 is outside the 60 percent activity test for day 0, so today carries no other row or provider figure for them and the day's dollar tie (every dollar once) is untouched.
export const TODAY_HEAVY_PERSON = 2
// why(perf): dev's busy account writes about 70,000 rows EVERY day, not only today, and the rollup gate reads every row written in the last two days (DEFAULT_RETAG_LOOKBACK_DAYS), so late in a UTC day it aggregates yesterday's 70,000 as well. The heavy person gets the same rows on the two days before the anchor, written when they happened. (2 * 31 + 1 * 17) % 100 = 79 and (2 * 31 + 2 * 17) % 100 = 96 also fail the activity test, so those days carry no other row or provider figure for them either; a third day (13) would.
export const TODAY_HEAVY_PAST_DAYS = 2
const TODAY_HEAVY_SESSIONS = 40

export const OPERATOR_LONG_SESSION_ROWS = 160

export const CI_VOLUME: Omit<VolumeSeedParams, 'anchorDay'> = {
  people: 14_000,
  days: 90,
  signedInPeople: 700,
  enrolledPeople: 5_000,
  provisionalShare: 0.4,
  regions: 3,
  businessUnits: 50,
  projects: 200,
  sessionRowsPerDay: 4,
  heavyPeople: 5,
  heavySessionsPerDay: 150,
  heavyDevices: 6,
  heavyProjects: 12,
  operatorRowsPerDay: 10_000,
}

export interface VolumeSeedStep {
  name: string
  sql: string
  bulk?: true
}

export interface VolumeSeedTiming {
  name: string
  ms: number
  rows: number | null
}

type Client = ReturnType<typeof postgres>

function int(name: string, v: number, min: number, max: number): number {
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new Error(`volume seed: ${name} must be an integer in [${min}, ${max}], got ${v}`)
  }
  return v
}

export function resolveVolumeParams(p: VolumeSeedParams) {
  const people = int('people', p.people, 10, 100_000)
  const days = int('days', p.days, 1, 800)
  const dayOffset = int('dayOffset', p.dayOffset ?? 0, 0, 40_000)
  const signedIn = int('signedInPeople', p.signedInPeople, 1, people)
  const enrolled = int('enrolledPeople', p.enrolledPeople, 0, people - signedIn)
  const regions = int('regions', p.regions, 1, 20)
  const businessUnits = int('businessUnits', p.businessUnits, regions, 999)
  const projects = int('projects', p.projects, businessUnits, 99_999)
  if (projects % businessUnits !== 0) {
    throw new Error('volume seed: projects must be a multiple of businessUnits')
  }
  const sessionRows = int('sessionRowsPerDay', p.sessionRowsPerDay, 1, 64)
  const heavy = int('heavyPeople', p.heavyPeople, 0, signedIn)
  const heavySessions = int('heavySessionsPerDay', p.heavySessionsPerDay, 1, 2_000)
  const heavyProjects = int('heavyProjects', p.heavyProjects, 1, projects)
  const heavyDevices = int('heavyDevices', p.heavyDevices, 1, heavyProjects)
  const projectsPerPerson = int('projectsPerPerson', p.projectsPerPerson ?? 1, 1, projects / businessUnits)
  const ramp = p.untaggedRamp
  if (ramp) {
    for (const d of [ramp.fromDay, ramp.toDay]) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) {
        throw new Error(`volume seed: untaggedRamp days must be YYYY-MM-DD, got ${d}`)
      }
    }
    if (!(ramp.fromDay < ramp.toDay)) throw new Error('volume seed: untaggedRamp.fromDay must be before toDay')
    for (const pct of [ramp.untaggedFromPct, ramp.untaggedToPct]) int('untaggedRamp percent', pct, 0, 100)
  }
  const operatorRows =
    p.operatorRowsPerDay === undefined ? 0 : int('operatorRowsPerDay', p.operatorRowsPerDay, 1, 80_000)
  if (operatorRows % 4 !== 0) throw new Error('volume seed: operatorRowsPerDay must be a multiple of 4')
  const operatorLongRows = Math.floor((operatorRows * 4) / 5 / OPERATOR_LONG_SESSION_ROWS) * OPERATOR_LONG_SESSION_ROWS
  if (operatorRows > 0 && heavy < 2) throw new Error('volume seed: a fleet operator needs heavyPeople >= 2')
  if (!(p.provisionalShare >= 0 && p.provisionalShare <= 1)) {
    throw new Error('volume seed: provisionalShare must be between 0 and 1')
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.anchorDay) || Number.isNaN(Date.parse(`${p.anchorDay}T00:00:00Z`))) {
    throw new Error(`volume seed: anchorDay must be YYYY-MM-DD, got ${p.anchorDay}`)
  }
  const todayHeavyRows =
    p.todayHeavyRows === undefined ? 0 : int('todayHeavyRows', p.todayHeavyRows, TODAY_HEAVY_SESSIONS, 500_000)
  const todayHeavyPastDays =
    p.todayHeavyPastDays === undefined ? 0 : int('todayHeavyPastDays', p.todayHeavyPastDays, 0, TODAY_HEAVY_PAST_DAYS)
  if (todayHeavyPastDays > 0 && todayHeavyRows === 0) throw new Error('volume seed: todayHeavyPastDays needs todayHeavyRows')
  if (todayHeavyRows > 0) {
    if (dayOffset !== 0) throw new Error('volume seed: todayHeavyRows needs dayOffset 0 (the heavy day is today)')
    if (heavy < TODAY_HEAVY_PERSON + 1) throw new Error('volume seed: todayHeavyRows needs heavyPeople >= 3')
    if (heavyDevices < 2) throw new Error('volume seed: todayHeavyRows needs heavyDevices >= 2')
  }
  const provisional = Math.round(enrolled * p.provisionalShare)
  const confirmed = enrolled - provisional
  const firstDay = new Date(Date.parse(`${p.anchorDay}T00:00:00Z`) - (dayOffset + days - 1) * 86_400_000)
    .toISOString()
    .slice(0, 10)
  return {
    people,
    days,
    dayOffset,
    anchorDay: p.anchorDay,
    firstDay,
    signedIn,
    enrolledConfirmed: confirmed,
    enrolledProvisional: provisional,
    lastConfirmedN: signedIn + confirmed,
    lastDeviceN: signedIn + enrolled,
    regions,
    businessUnits,
    projects,
    projectsPerUnit: projects / businessUnits,
    sessionRows,
    heavy,
    heavyRows: heavySessions * 4,
    heavyDevices,
    heavyProjects,
    projectsPerPerson,
    usdScale: int('usdScale', p.usdScale ?? 1, 1, 20),
    usdFactors: p.usdFactors ?? null,
    everyoneHasClaude: p.everyoneHasClaude ?? false,
    untaggedRamp: ramp ?? null,
    operatorRows,
    operatorLongRows,
    todayHeavyRows,
    todayHeavyPastDays,
    weekends: p.weekends ?? 'calendar',
  }
}

export type ResolvedVolumeParams = ReturnType<typeof resolveVolumeParams>

const dayExpr = (r: ResolvedVolumeParams) => `(DATE '${r.anchorDay}' - d)`
const activeExpr = (r: ResolvedVolumeParams) =>
  `((p.operator OR ((p.n * 31 + d * 17) % 100) < 60) AND ${r.weekends === 'anchor' ? '(d % 7) < 5' : `EXTRACT(ISODOW FROM ${dayExpr(r)}) < 6`})`
const baseUsd = (r: ResolvedVolumeParams, factor: 'usd_factor' | 'copilot_factor' = 'usd_factor') =>
  r.usdFactors
    ? `((2 + ((p.n * 13 + d * 7) % 100) / 50.0) * p.${factor})`
    : `((0.5 + ((p.n * 13 + d * 7) % 500) / 100.0) * CASE WHEN p.n % 50 = 0 OR p.n <= ${r.heavy} THEN 10 ELSE 1 END${r.usdScale === 1 ? '' : ` * ${r.usdScale}`})`
const WRITTEN = `(now() - interval '1 hour')`
const SESSION_AT_FOR = (r: ResolvedVolumeParams) =>
  `((${dayExpr(r)})::timestamp AT TIME ZONE 'UTC'
                 + make_interval(hours => 8 + s.i % 8, mins => (p.n + s.i / 8) % 60, secs => (k - 1) % 4)
                 + CASE WHEN s.long THEN make_interval(mins => ((k - 1) % ${OPERATOR_LONG_SESSION_ROWS}) / 4) ELSE interval '0' END)`
const SESSION_WRITTEN_FOR = (r: ResolvedVolumeParams) =>
  `LEAST(${SESSION_AT_FOR(r)} + interval '2 minutes', ${WRITTEN})`
const v4 = (expr: string) =>
  `(overlay(overlay(md5(${expr}) placing '4' from 13) placing '8' from 17))::uuid::text`

export function volumeSeedSteps(params: VolumeSeedParams): VolumeSeedStep[] {
  const r = resolveVolumeParams(params)
  const B = r.businessUnits
  const BASE_USD = baseUsd(r)
  const BASE_COPILOT = baseUsd(r, 'copilot_factor')
  const pad3 = (e: string) => `lpad((${e})::text, 3, '0')`
  // why(invariant): with projectsPerPerson > 1 a person who is not heavy has 2 or 3 projects, as many projects apart in code order as there are Business Units, so a day's sessions stay in one.
  const multi = r.projectsPerPerson > 1
  const listBound = multi
    ? `CASE WHEN q.heavy THEN ${r.heavyProjects - 1} ELSE (1 + q.n % ${r.projectsPerPerson - 1}) END`
    : `CASE WHEN q.heavy THEN ${r.heavyProjects - 1} ELSE 0 END`
  const listStep = multi ? `i * CASE WHEN q.heavy THEN 1 ELSE ${B} END` : 'i'
  // why(invariant): untagged share by day; the default is the gate's seven in ten tagged, by the same expression as before.
  const ramp = r.untaggedRamp
  const taggedExpr = ramp
    ? `(p.class <> 'provisional' AND ('x' || substr(md5(p.n || '-' || d || '-' || s0.i), 1, 6))::bit(24)::int % 100 >=
         (${ramp.untaggedFromPct} + (${ramp.untaggedToPct} - ${ramp.untaggedFromPct}) *
          LEAST(1, GREATEST(0, ((${dayExpr(r)}) - DATE '${ramp.fromDay}')::numeric / (DATE '${ramp.toDay}' - DATE '${ramp.fromDay}')))))`
    : `(p.class <> 'provisional' AND (p.n + d + s0.i) % 10 < 7)`
  return [
    {
      name: 'regions',
      sql: `
        INSERT INTO region (code, display_name)
        SELECT 'vol-r' || g, 'Volume region ' || g FROM generate_series(1, ${r.regions}) g`,
    },
    {
      name: 'region roots',
      sql: `
        INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
        SELECT rg.id, NULL, replace(rg.code, '-', '_')::ltree, 'default', rg.display_name || ' (default)', 'bu', true
          FROM region rg WHERE rg.code LIKE 'vol-r%'`,
    },
    {
      name: 'business units',
      sql: `
        INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
        SELECT root.region_id, root.id, (root.path::text || '.bu_' || ${pad3('b')})::ltree,
               'vol-bu-' || ${pad3('b')}, 'Volume Business Unit ' || ${pad3('b')}, 'bu', true
          FROM generate_series(1, ${B}) b
          JOIN region rg ON rg.code = 'vol-r' || (1 + (b - 1) % ${r.regions})
          JOIN org_unit root ON root.region_id = rg.id AND root.parent_id IS NULL`,
    },
    {
      name: 'teams',
      sql: `
        INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
        SELECT bu.region_id, bu.id, (bu.path::text || '.t' || k)::ltree,
               replace(bu.code, 'vol-bu-', 'vol-tm-') || '-' || k, bu.display_name || ' team ' || k, 'team', false
          FROM org_unit bu CROSS JOIN generate_series(1, 2) k
         WHERE bu.code LIKE 'vol-bu-%'`,
    },
    {
      name: 'person map',
      sql: `
        CREATE UNLOGGED TABLE volume_seed_person AS
        SELECT n,
               CASE WHEN n <= ${r.signedIn} THEN 'user'
                    WHEN n <= ${r.lastConfirmedN} THEN 'enrolled'
                    WHEN n <= ${r.lastDeviceN} THEN 'provisional'
                    ELSE 'provider' END AS class,
               (1 + floor(${B} * power(((n::bigint * 7919) % 1000) / 1000.0, 2)))::int AS bu,
               (n % 3)::int AS slot,
               -- Claude: everyone with a device (Claude Code), and six in ten of the
               -- rest, half on Claude Code with no device and half on the chat app.
               CASE WHEN n <= ${r.lastDeviceN} THEN 'claude-code'
                    WHEN ${r.everyoneHasClaude ? 'true' : 'n % 10 < 6'} THEN ${r.everyoneHasClaude ? `'claude-ai'` : `CASE WHEN n % 2 = 0 THEN 'claude-code' ELSE 'claude-ai' END`}
                    END AS claude_tool,
               ${r.usdFactors ? `(${r.usdFactors.claude})::numeric AS usd_factor, (${r.usdFactors.copilot})::numeric AS copilot_factor,` : ''}
               (n % 10 >= 3) AS copilot,
               (n % 10 = 9) AS copilot_agent,
               (n <= ${r.heavy}) AS heavy,
               -- The fleet operator works every weekday (issue 762). Not weekends: the
               -- estate's last usage day must stay a full weekday, as the gate's
               -- other checks expect.
               (n = ${r.heavy} AND ${r.operatorRows} > 0) AS operator,
               (n = ${TODAY_HEAVY_PERSON} AND ${r.todayHeavyRows} > 0) AS today_heavy,
               -- Session rows on an active day: the operator's fleet, a heavy
               -- person's many sessions, or one.
               CASE WHEN n = ${r.heavy} AND ${r.operatorRows} > 0 THEN ${r.operatorRows}
                    WHEN n <= ${r.heavy} THEN ${r.heavyRows} ELSE ${r.sessionRows} END AS day_rows,
               NULL::uuid[] AS instances, NULL::uuid[] AS projects, NULL::uuid[] AS project_cous,
               NULL::uuid AS teammate_id, NULL::uuid AS standin_id, NULL::uuid AS instance_id,
               NULL::uuid AS unit_id, NULL::uuid AS region_id, NULL::uuid AS cou_id,
               NULL::uuid AS standin_unit_id, NULL::uuid AS standin_region_id,
               NULL::uuid AS project_id, NULL::uuid AS project_cou_id
          FROM generate_series(1, ${r.people}) n`,
    },
    { name: 'person map key', sql: `ALTER TABLE volume_seed_person ADD PRIMARY KEY (n)` },
    {
      name: 'people',
      sql: `
        INSERT INTO teammate
          (entra_oid, email, display_name, region_id, org_unit_id, role, is_active,
           signed_in_at, device_confirmed_at)
        SELECT 'vol-oid-' || p.n, 'p' || lpad(p.n::text, 6, '0') || '@volume.test',
               'Person ' || lpad(p.n::text, 6, '0'), u.region_id, u.id, 'developer', true,
               -- A person with a confirmed device signed in to get it (mig 0180).
               -- Everyone else has done neither: they are known from a provider
               -- report, or their device is waiting for them.
               CASE WHEN p.class IN ('user', 'enrolled')
                    THEN (DATE '${r.firstDay}')::timestamp AT TIME ZONE 'UTC' END,
               CASE WHEN p.class IN ('user', 'enrolled')
                    THEN (DATE '${r.firstDay}')::timestamp AT TIME ZONE 'UTC' END
          FROM volume_seed_person p
          JOIN org_unit u ON u.code = CASE WHEN p.slot = 0 THEN 'vol-bu-' || ${pad3('p.bu')}
                                           ELSE 'vol-tm-' || ${pad3('p.bu')} || '-' || p.slot END`,
    },
    {
      name: 'person map: people',
      sql: `
        UPDATE volume_seed_person p
           SET teammate_id = t.id, unit_id = t.org_unit_id, region_id = t.region_id, cou_id = bu.id
          FROM teammate t, org_unit bu
         WHERE t.entra_oid = 'vol-oid-' || p.n
           AND bu.code = 'vol-bu-' || ${pad3('p.bu')}`,
    },
    {
      name: 'reporting lines',
      sql: `
        INSERT INTO directory_roster (oid, display_name, manager_oid, job_title)
        SELECT 'vol-oid-' || p.n, 'Person ' || lpad(p.n::text, 6, '0'),
               CASE WHEN p.n > 1 THEN 'vol-oid-' || ((p.n - 2) / 10 + 1) END,
               'Job title ' || (p.n % 40)
          FROM volume_seed_person p
         WHERE p.teammate_id IS NOT NULL;
        SELECT rebuild_reporting_lines()`,
    },
    {
      name: 'stand-ins',
      sql: `
        INSERT INTO teammate
          (entra_oid, email, display_name, role, region_id, org_unit_id, provisional, signed_in_at)
        SELECT 'provisional:vol-' || p.n, t.email, t.email, 'developer', root.region_id, root.id, true, NULL
          FROM volume_seed_person p
          JOIN teammate t ON t.id = p.teammate_id
          JOIN region rg ON rg.code = 'vol-r1'
          JOIN org_unit root ON root.region_id = rg.id AND root.parent_id IS NULL
         WHERE p.class = 'provisional'`,
    },
    {
      name: 'person map: stand-ins',
      sql: `
        UPDATE volume_seed_person p
           SET standin_id = s.id, standin_unit_id = s.org_unit_id, standin_region_id = s.region_id
          FROM teammate s
         WHERE s.entra_oid = 'provisional:vol-' || p.n`,
    },
    {
      name: 'projects',
      sql: `
        INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, is_onboarded)
        SELECT 'VOL-' || lpad(j::text, 5, '0'), encode(sha256(convert_to('VOL-' || lpad(j::text, 5, '0'), 'UTF8')), 'hex'),
               'Volume project ' || lpad(j::text, 5, '0'), 'billable', bu.region_id, bu.id, true
          FROM generate_series(1, ${r.projects}) j
          JOIN org_unit bu ON bu.code = 'vol-bu-' || ${pad3(`1 + (j - 1) % ${B}`)}`,
    },
    {
      name: 'person map: projects',
      sql: `
        UPDATE volume_seed_person p
           SET project_id = pr.id, project_cou_id = pr.cost_owning_unit_id
          FROM project pr
         WHERE pr.code = 'VOL-' || lpad((p.bu + ${B} * (p.n % ${r.projectsPerUnit}))::text, 5, '0')`,
    },
    {
      name: 'person map: project lists',
      sql: `
        UPDATE volume_seed_person p
           SET projects = l.ids, project_cous = l.cous
          FROM (
            SELECT q.n, array_agg(pr.id ORDER BY i) AS ids, array_agg(pr.cost_owning_unit_id ORDER BY i) AS cous
              FROM volume_seed_person q
             CROSS JOIN LATERAL generate_series(0, ${listBound}) i
              JOIN project pr
                ON pr.code = 'VOL-' || lpad((1 + (q.bu + ${B} * (q.n % ${r.projectsPerUnit}) - 1 + ${listStep}) % ${r.projects})::text, 5, '0')
             GROUP BY q.n
          ) l
         WHERE l.n = p.n`,
    },
    {
      name: 'memberships',
      sql: `
        INSERT INTO project_assignment (project_id, teammate_id, effective, role)
        SELECT m.project_id, p.teammate_id, tstzrange('2020-01-01T00:00:00Z'::timestamptz, NULL::timestamptz), 'member'
          FROM volume_seed_person p
         CROSS JOIN LATERAL unnest(p.projects) AS m(project_id)
         WHERE p.class IN ('user', 'enrolled')`,
    },
    {
      name: 'devices: confirmed',
      sql: `
        INSERT INTO instance_attestation
          (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
           tool, ts_start, region_id, org_unit_id, cost_owning_unit_id, attestation_state, identity_state)
        SELECT gen_random_uuid(), 'vol-oid-' || p.n, t.email, p.teammate_id, pr.code_hash, pr.code,
               'claude-code', (DATE '${r.firstDay}')::timestamp AT TIME ZONE 'UTC',
               p.region_id, p.unit_id, pr.cost_owning_unit_id, 'attested', 'confirmed'
          FROM volume_seed_person p
          JOIN teammate t ON t.id = p.teammate_id
         CROSS JOIN LATERAL generate_series(1, CASE WHEN p.heavy THEN ${r.heavyDevices} ELSE 1 END) dev
          JOIN project pr ON pr.id = p.projects[dev]
         WHERE p.class IN ('user', 'enrolled')`,
    },
    {
      name: 'devices: unconfirmed',
      sql: `
        INSERT INTO instance_attestation
          (instance_id, principal_oid, teammate_id, tool, ts_start, region_id, org_unit_id,
           attestation_state, identity_state, claimed_email)
        SELECT gen_random_uuid(), 'provisional:vol-' || p.n, p.standin_id, 'claude-code',
               (DATE '${r.firstDay}')::timestamp AT TIME ZONE 'UTC',
               p.standin_region_id, p.standin_unit_id, 'unassigned', 'provisional', t.email
          FROM volume_seed_person p
          JOIN teammate t ON t.id = p.teammate_id
         WHERE p.class = 'provisional'`,
    },
    {
      name: 'person map: devices',
      sql: `
        UPDATE volume_seed_person p
           SET instances = l.ids, instance_id = l.ids[1]
          FROM (
            SELECT ia.teammate_id, array_agg(ia.instance_id ORDER BY ia.instance_id) AS ids
              FROM instance_attestation ia GROUP BY ia.teammate_id
          ) l
         WHERE l.teammate_id = COALESCE(p.standin_id, p.teammate_id)
           AND p.class <> 'provider'`,
    },
    { name: 'person map: statistics', sql: `ANALYZE volume_seed_person` },
    {
      name: 'sessions',
      bulk: true,
      sql: `
        INSERT INTO attribution_record
          (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
           tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis,
           ts_event, ts_recorded, claude_session_id, identity_state, billing_lane)
        SELECT p.instances[1 + s.i % cardinality(p.instances)],
               COALESCE(p.standin_id, p.teammate_id),
               -- The fleet operator tags everything to their first project, as the fleet does
               -- on dev (issue 768): My project then reads a month of the fleet's rows.
               CASE WHEN s.tagged THEN p.projects[CASE WHEN p.operator THEN 1 ELSE 1 + s.i % cardinality(p.projects) END] END,
               COALESCE(p.standin_region_id, p.region_id),
               COALESCE(p.standin_unit_id, p.unit_id),
               CASE WHEN s.tagged THEN p.project_cous[CASE WHEN p.operator THEN 1 ELSE 1 + s.i % cardinality(p.projects) END] END,
               'claude-code',
               -- By request, not session: 'rest of day: by model' mirrors this
               -- expression, and the operator's sessions are not four rows each.
               CASE WHEN ((k - 1) / 4) % 2 = 0 THEN 'claude-sonnet-4-5' ELSE 'claude-opus-4-1' END,
               (ARRAY['input', 'output', 'cache-read', 'cache-write'])[1 + (k - 1) % 4],
               1000 + ((p.n + d + k) % 900) * 10,
               round((${BASE_USD} / p.day_rows)::numeric, 6),
               'tier-1', 'estimated',
               ${SESSION_AT_FOR(r)},
               ${SESSION_WRITTEN_FOR(r)},
               ${v4(`'vol-session-' || p.n || '-' || d || '-' || s.i`)},
               CASE WHEN p.class = 'provisional' THEN 'provisional' ELSE 'confirmed' END,
               'provider-billed'
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         CROSS JOIN LATERAL generate_series(1, p.day_rows) k
         CROSS JOIN LATERAL (
           -- The session a row belongs to: four rows each, except the fleet
           -- operator's long sessions (OPERATOR_LONG_SESSION_ROWS each), which
           -- come first.
           SELECT CASE WHEN NOT p.operator THEN (k - 1) / 4
                       WHEN k <= ${r.operatorLongRows} THEN (k - 1) / ${OPERATOR_LONG_SESSION_ROWS}
                       ELSE ${r.operatorLongRows / OPERATOR_LONG_SESSION_ROWS} + (k - ${r.operatorLongRows} - 1) / 4 END AS i,
                  (p.operator AND k <= ${r.operatorLongRows}) AS long
         ) s0
         CROSS JOIN LATERAL (
           SELECT s0.i, s0.long, ${taggedExpr} AS tagged
         ) s
         WHERE p.class <> 'provider' AND ${activeExpr(r)}`,
    },
    {
      name: 'today: one heavy person-day',
      bulk: true,
      sql: `
        INSERT INTO attribution_record
          (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
           tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis,
           ts_event, ts_recorded, claude_session_id, identity_state, billing_lane, project_basis)
        SELECT p.instances[1 + s.i % 2],
               p.teammate_id,
               CASE WHEN s.tagged THEN p.projects[1 + s.i % cardinality(p.projects)] END,
               p.region_id,
               p.unit_id,
               CASE WHEN s.tagged THEN p.project_cous[1 + s.i % cardinality(p.projects)] END,
               'claude-code',
               CASE WHEN ((k - 1) / 4) % 10 < 6 THEN 'claude-sonnet-4-5'
                    WHEN ((k - 1) / 4) % 10 < 9 THEN 'claude-opus-4-1'
                    ELSE 'claude-haiku-4-5' END,
               (ARRAY['input', 'output', 'cache-read', 'cache-write'])[1 + (k - 1) % 4],
               1000 + ((p.n + k) % 900) * 10,
               -- why(volume): no dollars. The person has no provider figure today, and a dollar with no provider day would break the gate's every-dollar-once check; the rows and tokens are what the routes have to read.
               0,
               'tier-1', 'estimated',
               ts.at,
               LEAST(ts.at + interval '2 minutes', now()),
               ${v4(`'vol-today-' || p.n || '-' || s.i`)},
               'confirmed',
               'provider-billed',
               CASE WHEN s.tagged THEN 'person-tag' END
          FROM volume_seed_person p
         CROSS JOIN generate_series(1, ${r.todayHeavyRows}) k
         CROSS JOIN LATERAL (
           -- Forty sessions, one after another, alternating between the first two devices;
           -- seven in ten are tagged to a project, the rest are not.
           SELECT (k - 1) / ${Math.ceil(r.todayHeavyRows / TODAY_HEAVY_SESSIONS)} AS i,
                  (((k - 1) / ${Math.ceil(r.todayHeavyRows / TODAY_HEAVY_SESSIONS)}) % 10) < 7 AS tagged
         ) s
         CROSS JOIN LATERAL (
           -- Spread evenly over the hours so far today (UTC), whatever the hour the gate runs at.
           SELECT (DATE '${r.anchorDay}')::timestamp AT TIME ZONE 'UTC'
                  + make_interval(secs => ((k - 1)::double precision / ${r.todayHeavyRows})
                      * GREATEST(EXTRACT(EPOCH FROM now() - (DATE '${r.anchorDay}')::timestamp AT TIME ZONE 'UTC') - 60, 60)) AS at
         ) ts
         WHERE p.today_heavy`,
    },
    {
      name: 'today: the heavy person\'s days before',
      bulk: true,
      sql: `
        INSERT INTO attribution_record
          (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
           tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis,
           ts_event, ts_recorded, claude_session_id, identity_state, billing_lane, project_basis)
        SELECT p.instances[1 + s.i % 2],
               p.teammate_id,
               CASE WHEN s.tagged THEN p.projects[1 + s.i % cardinality(p.projects)] END,
               p.region_id,
               p.unit_id,
               CASE WHEN s.tagged THEN p.project_cous[1 + s.i % cardinality(p.projects)] END,
               'claude-code',
               CASE WHEN ((k - 1) / 4) % 10 < 6 THEN 'claude-sonnet-4-5'
                    WHEN ((k - 1) / 4) % 10 < 9 THEN 'claude-opus-4-1'
                    ELSE 'claude-haiku-4-5' END,
               (ARRAY['input', 'output', 'cache-read', 'cache-write'])[1 + (k - 1) % 4],
               1000 + ((p.n + k) % 900) * 10,
               -- why(volume): no dollars, as today: the person has no provider figure on these days either.
               0,
               'tier-1', 'estimated',
               ts.at,
               LEAST(ts.at + interval '2 minutes', now()),
               ${v4(`'vol-before-' || p.n || '-' || hd || '-' || s.i`)},
               'confirmed',
               'provider-billed',
               CASE WHEN s.tagged THEN 'person-tag' END
          FROM volume_seed_person p
         CROSS JOIN generate_series(1, ${r.todayHeavyPastDays}) hd
         CROSS JOIN generate_series(1, ${r.todayHeavyRows}) k
         CROSS JOIN LATERAL (
           SELECT (k - 1) / ${Math.ceil(r.todayHeavyRows / TODAY_HEAVY_SESSIONS)} AS i,
                  (((k - 1) / ${Math.ceil(r.todayHeavyRows / TODAY_HEAVY_SESSIONS)}) % 10) < 7 AS tagged
         ) s
         CROSS JOIN LATERAL (
           SELECT (DATE '${r.anchorDay}' - hd)::timestamp AT TIME ZONE 'UTC'
                  + make_interval(secs => ((k - 1)::double precision / ${r.todayHeavyRows}) * 86340) AS at
         ) ts
         WHERE p.today_heavy`,
    },
    {
      name: 'claude: provider days',
      bulk: true,
      sql: `
        INSERT INTO actual_spend
          (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
           region_id, org_unit_id, cost_owning_unit_id, dimension_source, pulled_at)
        SELECT p.teammate_id, ${dayExpr(r)}, p.claude_tool,
               4000 + ((p.n + d) % 900) * 40, 1000 + ((p.n + d) % 900) * 10,
               round((${BASE_USD} * 1.25)::numeric, 6), 'anthropic-analytics-api',
               p.region_id, p.unit_id, p.cou_id, 'ingest-snapshot', ${WRITTEN}
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         WHERE p.claude_tool IS NOT NULL AND ${activeExpr(r)}`,
    },
    {
      name: 'claude: provider lane',
      bulk: true,
      sql: `
        INSERT INTO provider_usage_fact
          (source, provider, teammate_id, actor_ref, date, tool, model, cost_type,
           region_id, org_unit_id, cost_owning_unit_id, cost_usd,
           input_tokens, output_tokens, requests, pulled_at)
        SELECT 'anthropic-analytics-api', 'anthropic', p.teammate_id,
               'p' || lpad(p.n::text, 6, '0') || '@volume.test', ${dayExpr(r)}, p.claude_tool,
               m.model, m.cost_type, p.region_id, p.unit_id, p.cou_id,
               CASE WHEN m.cost_type IS NOT NULL THEN round((${BASE_USD} * 1.25 * m.share)::numeric, 6) END,
               CASE WHEN m.cost_type IS NULL THEN (4000 + ((p.n + d) % 900) * 40) * m.share END,
               CASE WHEN m.cost_type IS NULL THEN (1000 + ((p.n + d) % 900) * 10) * m.share END,
               CASE WHEN m.cost_type IS NULL THEN 10 END,
               ${WRITTEN}
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         CROSS JOIN (VALUES ('claude-sonnet-4-5', 'tokens', 0.6), ('claude-opus-4-1', 'tokens', 0.4),
                            ('claude-sonnet-4-5', NULL, 0.6), ('claude-opus-4-1', NULL, 0.4))
               AS m(model, cost_type, share)
         WHERE p.claude_tool IS NOT NULL AND ${activeExpr(r)}`,
    },
    {
      name: 'copilot: provider days',
      bulk: true,
      sql: `
        INSERT INTO reconciliation_record
          (teammate_id, provider, enterprise_ref, period_date, category, scope,
           region_id, org_unit_id, cost_owning_unit_id, actual_qty, actual_unit_type,
           actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status, computed_at)
        SELECT p.teammate_id, 'github', 'vol-enterprise', ${dayExpr(r)}, c.category, 'teammate',
               p.region_id, p.unit_id, p.cou_id,
               round((${BASE_COPILOT} * c.share * 25)::numeric, 6), 'ai-credits',
               round((${BASE_COPILOT} * c.share)::numeric, 6), 0, round((${BASE_COPILOT} * c.share)::numeric, 6),
               'billed', 'untagged', 'proposed', ${WRITTEN}
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         CROSS JOIN (VALUES ('copilot_interactive', 0.5, false), ('copilot_coding_agent', 0.3, true))
               AS c(category, share, agent_only)
         WHERE p.copilot AND (NOT c.agent_only OR p.copilot_agent) AND ${activeExpr(r)}`,
    },
    {
      name: 'copilot: provider lane',
      bulk: true,
      sql: `
        INSERT INTO provider_usage_fact
          (source, provider, teammate_id, actor_ref, date, tool, model, cost_type,
           region_id, org_unit_id, cost_owning_unit_id, cost_usd, requests, pulled_at)
        SELECT 'copilot-consumption:vol-enterprise', 'github', p.teammate_id,
               'p' || lpad(p.n::text, 6, '0') || '@volume.test', ${dayExpr(r)}, c.tool,
               f.model, f.cost_type, p.region_id, p.unit_id, p.cou_id,
               CASE WHEN f.cost_type IS NOT NULL THEN round((${BASE_COPILOT} * c.share)::numeric, 6) END,
               CASE WHEN f.cost_type IS NULL THEN 20 END,
               ${WRITTEN}
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         CROSS JOIN (VALUES ('copilot-cli', 0.5, false), ('copilot-agent', 0.3, true))
               AS c(tool, share, agent_only)
         CROSS JOIN (VALUES (NULL, 'ai-credits'), ('gpt-5', NULL)) AS f(model, cost_type)
         WHERE p.copilot AND (NOT c.agent_only OR p.copilot_agent) AND ${activeExpr(r)}`,
    },
    {
      name: 'rest of day: claude code',
      bulk: true,
      sql: `
        INSERT INTO unaccounted_usage
          (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, computed_at)
        SELECT p.teammate_id, p.region_id, p.unit_id, ${dayExpr(r)}, 'claude-code',
               GREATEST(0, round((${BASE_USD} * 1.25)::numeric, 6) - o.otel_usd)::numeric(14, 6),
               GREATEST(0, (5000 + ((p.n + d) % 900) * 50) - o.otel_tokens)::bigint,
               'api-reconciled', ${WRITTEN}
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         CROSS JOIN LATERAL (
           SELECT CASE WHEN p.class IN ('user', 'enrolled')
                       THEN round((${BASE_USD} / p.day_rows)::numeric, 6) * p.day_rows ELSE 0 END AS otel_usd,
                  -- The provider's tokens are uncached input and output, so only the 'input' and
                  -- 'output' rows of 'sessions' ((k - 1) % 4 < 2) count against them, as the reconciler does.
                  CASE WHEN p.class IN ('user', 'enrolled')
                       THEN (SELECT COALESCE(SUM(1000 + ((p.n + d + k) % 900) * 10), 0)
                               FROM generate_series(1, p.day_rows) k WHERE (k - 1) % 4 < 2)
                       ELSE 0 END AS otel_tokens
         ) o
         WHERE p.claude_tool = 'claude-code' AND p.class IN ('user', 'enrolled') AND ${activeExpr(r)}`,
    },
    {
      name: 'rest of day: copilot',
      bulk: true,
      sql: `
        INSERT INTO unaccounted_usage
          (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, computed_at, model_gap_reason)
        SELECT p.teammate_id, p.region_id, p.unit_id, ${dayExpr(r)}, 'copilot-cli',
               round((${BASE_COPILOT} * 0.5)::numeric, 6), 0, 'api-reconciled', ${WRITTEN}, 'provider-day-grain'
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         WHERE p.copilot AND p.class IN ('user', 'enrolled') AND ${activeExpr(r)}`,
    },
    {
      name: 'rest of day: copilot coding agent',
      bulk: true,
      sql: `
        INSERT INTO unaccounted_usage
          (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, source, computed_at, model_gap_reason)
        SELECT p.teammate_id, p.region_id, p.unit_id, ${dayExpr(r)}, 'copilot-agent', 'coding-agent',
               round((${BASE_COPILOT} * 0.3)::numeric, 6), 0, 'api-reconciled', ${WRITTEN}, 'provider-day-grain'
          FROM volume_seed_person p
         CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
         WHERE p.copilot AND p.copilot_agent AND p.class IN ('user', 'enrolled') AND ${activeExpr(r)}`,
    },
    { name: 'rest of day: statistics', sql: `ANALYZE unaccounted_usage` },
    {
      name: 'rest of day: by model',
      bulk: true,
      sql: `
        WITH floored AS (
          SELECT u.id, m.model, u.cost_usd AS r_usd, u.tokens AS r_tok,
                 GREATEST(0, round((${BASE_USD} * 1.25 * m.share)::numeric, 6) - o.otel_usd) AS f_usd,
                 GREATEST(0, ((5000 + ((p.n + d) % 900) * 50) * m.share)::bigint - o.otel_tokens) AS f_tok
            FROM volume_seed_person p
           CROSS JOIN generate_series(${r.dayOffset}, ${r.dayOffset + r.days - 1}) d
           CROSS JOIN (VALUES ('claude-sonnet-4-5', 0.6), ('claude-opus-4-1', 0.4)) AS m(model, share)
           CROSS JOIN LATERAL (
             SELECT CASE WHEN p.class IN ('user', 'enrolled')
                         THEN round((${BASE_USD} / p.day_rows)::numeric, 6) * COUNT(*) ELSE 0 END AS otel_usd,
                    CASE WHEN p.class IN ('user', 'enrolled')
                         THEN COALESCE(SUM(1000 + ((p.n + d + k) % 900) * 10) FILTER (WHERE (k - 1) % 4 < 2), 0)
                         ELSE 0 END AS otel_tokens
               FROM generate_series(1, p.day_rows) k
              WHERE (CASE WHEN ((k - 1) / 4) % 2 = 0 THEN 'claude-sonnet-4-5' ELSE 'claude-opus-4-1' END) = m.model
           ) o
            JOIN unaccounted_usage u
              ON u.teammate_id = p.teammate_id AND u.day = ${dayExpr(r)} AND u.tool = 'claude-code'
           WHERE p.claude_tool = 'claude-code' AND p.class IN ('user', 'enrolled') AND ${activeExpr(r)}
        ), alloc AS (
          SELECT id, model,
                 LEAST(f_usd, GREATEST(0, r_usd - COALESCE(SUM(f_usd) OVER w_usd, 0)))::numeric(14, 6) AS cost_usd,
                 LEAST(f_tok, GREATEST(0, r_tok - COALESCE(SUM(f_tok) OVER w_tok, 0)))::bigint AS tokens
            FROM floored
          WINDOW w_usd AS (PARTITION BY id ORDER BY f_usd DESC, model ASC
                           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
                 w_tok AS (PARTITION BY id ORDER BY f_tok DESC, model ASC
                           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
        )
        INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens)
        SELECT id, model, cost_usd, tokens FROM alloc WHERE cost_usd > 0 OR tokens > 0`,
    },
    {
      name: 'statistics',
      sql: `ANALYZE region, org_unit, teammate, project, project_assignment, instance_attestation,
                    attribution_record, actual_spend, provider_usage_fact, reconciliation_record,
                    unaccounted_usage, unaccounted_usage_model`,
    },
  ]
}

export interface VolumeSeedOptions {
  onStep?: (timing: VolumeSeedTiming) => void
  skipConstraintTriggers?: boolean
  // why(perf): one index build over the loaded tables is far cheaper than keeping fifteen indexes current row by row.
  deferIndexes?: boolean
}

interface IndexDef {
  table: string
  name: string
  def: string
}

interface AttachedIndex extends IndexDef {
  parent: string
}

async function indexDefs(client: Client, tables: string[]): Promise<IndexDef[]> {
  const rows = await client.unsafe(
    `SELECT c.relname AS table, ic.relname AS name, pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE c.oid IN (SELECT t::regclass FROM unnest($1::text[]) t
                      UNION SELECT h.inhrelid FROM pg_inherits h WHERE h.inhparent IN (SELECT t::regclass FROM unnest($1::text[]) t))
      ORDER BY 1, 2`,
    [tables] as never[],
  )
  return rows.map((r) => ({ table: String(r.table), name: String(r.name), def: String(r.def) }))
}

async function droppableIndexes(client: Client, tables: string[]): Promise<IndexDef[]> {
  const rows = await client.unsafe(
    `SELECT c.relname AS table, ic.relname AS name, pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE c.oid IN (SELECT t::regclass FROM unnest($1::text[]) t
                      UNION SELECT h.inhrelid FROM pg_inherits h WHERE h.inhparent IN (SELECT t::regclass FROM unnest($1::text[]) t))
        AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid)
        AND NOT EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhrelid = i.indexrelid)
      ORDER BY 1, 2`,
    [tables] as never[],
  )
  return rows.map((r) => ({ table: String(r.table), name: String(r.name), def: String(r.def) }))
}

async function attachedIndexes(client: Client, tables: string[]): Promise<AttachedIndex[]> {
  const rows = await client.unsafe(
    `SELECT c.relname AS table, ic.relname AS name, pg_get_indexdef(i.indexrelid) AS def, pc.relname AS parent
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_inherits h ON h.inhrelid = i.indexrelid
       JOIN pg_class pc ON pc.oid = h.inhparent
      WHERE c.oid IN (SELECT h2.inhrelid FROM pg_inherits h2 WHERE h2.inhparent IN (SELECT t::regclass FROM unnest($1::text[]) t))
        AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = h.inhparent)
      ORDER BY 1, 2`,
    [tables] as never[],
  )
  return rows.map((r) => ({ table: String(r.table), name: String(r.name), def: String(r.def), parent: String(r.parent) }))
}

export function bulkTables(steps: VolumeSeedStep[]): string[] {
  return [
    ...new Set(
      steps
        .filter((st) => st.bulk)
        .map((st) => {
          const m = /INSERT INTO (\w+)/.exec(st.sql)
          if (!m) throw new Error(`volume seed step "${st.name}" is bulk but inserts into no table`)
          return m[1]!
        }),
    ),
  ]
}

export async function seedVolumeSources(
  client: Client,
  params: VolumeSeedParams,
  opts: VolumeSeedOptions = {},
): Promise<VolumeSeedTiming[]> {
  const { onStep } = opts
  const timings: VolumeSeedTiming[] = []
  const steps = volumeSeedSteps(params)
  const tables = opts.deferIndexes ? bulkTables(steps) : []
  const firstBulk = steps.findIndex((st) => st.bulk)
  const lastBulk = steps.length - 1 - [...steps].reverse().findIndex((st) => st.bulk)
  let before: IndexDef[] = []
  let dropped: IndexDef[] = []
  let attached: AttachedIndex[] = []
  const timed = async (name: string, fn: () => Promise<number | null>) => {
    const t0 = performance.now()
    const rows = await fn()
    const timing = { name, ms: Math.round(performance.now() - t0), rows }
    timings.push(timing)
    onStep?.(timing)
  }
  for (const [i, step] of steps.entries()) {
    if (opts.deferIndexes && i === firstBulk) {
      await timed('indexes: drop', async () => {
        before = await indexDefs(client, tables)
        dropped = await droppableIndexes(client, tables)
        attached = await attachedIndexes(client, tables)
        for (const ix of dropped) await client.unsafe(`DROP INDEX ${quoteIdent(ix.name)}`)
        return dropped.length
      })
    }
    const t0 = performance.now()
    try {
      const res =
        step.bulk && opts.skipConstraintTriggers
          ? await client.begin(async (trx) => {
              await trx.unsafe(`SET LOCAL session_replication_role = 'replica'`)
              return trx.unsafe(step.sql)
            })
          : await client.unsafe(step.sql)
      const timing = { name: step.name, ms: Math.round(performance.now() - t0), rows: res.count ?? null }
      timings.push(timing)
      onStep?.(timing)
    } catch (err) {
      throw new Error(`volume seed step "${step.name}" failed: ${(err as Error).message}`, { cause: err })
    }
    if (opts.deferIndexes && i === lastBulk) {
      await timed('indexes: rebuild', async () => {
        const build = async (sqlText: string) =>
          client.begin(async (trx) => {
            await trx.unsafe(`SET LOCAL maintenance_work_mem = '256MB'`)
            await trx.unsafe(sqlText)
          })
        const byTable = (ixs: IndexDef[]) => [...new Set(ixs.map((d) => d.table))]
        await Promise.all(
          byTable(dropped).map(async (table) => {
            for (const ix of dropped.filter((d) => d.table === table)) await build(ix.def)
          }),
        )
        await Promise.all(
          byTable(attached).map(async (table) => {
            for (const ix of attached.filter((d) => d.table === table)) await build(ix.def)
          }),
        )
        for (const ix of attached) {
          await client.unsafe(`ALTER INDEX ${quoteIdent(ix.parent)} ATTACH PARTITION ${quoteIdent(ix.name)}`)
        }
        const invalid = await client.unsafe(
          `SELECT ic.relname AS name FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
            WHERE NOT i.indisvalid AND i.indrelid IN (SELECT t::regclass FROM unnest($1::text[]) t)`,
          [tables] as never[],
        )
        if (invalid.length) {
          throw new Error(`volume seed: rebuilt indexes left invalid: ${invalid.map((r) => String(r.name)).join(', ')}`)
        }
        const after = await indexDefs(client, tables)
        const key = (d: IndexDef) => `${d.table} :: ${d.def}`
        const was = new Set(before.map(key))
        const now = new Set(after.map(key))
        const missing = [...was].filter((k) => !now.has(k))
        const extra = [...now].filter((k) => !was.has(k))
        if (missing.length || extra.length) {
          throw new Error(
            `volume seed: the rebuilt indexes differ from the schema's.\nmissing: ${missing.join('\n  ')}\nextra: ${extra.join('\n  ')}`,
          )
        }
        return dropped.length + attached.length
      })
    }
  }
  // why(perf): the visibility map that insert-driven autovacuum keeps set in production, so index-only scans behave as they do there; outside the steps because the demo keeper runs them in a transaction, where VACUUM is refused
  await timed('visibility map', async () => {
    await client.unsafe('VACUUM attribution_record')
    return null
  })
  return timings
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}
