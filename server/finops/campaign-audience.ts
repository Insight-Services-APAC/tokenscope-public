import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  LEVER_MEASURES,
  type AudienceKind,
  type AudienceRef,
  type CampaignAudience,
  type CampaignOptionsBody,
} from '../../shared/finops/campaigns'
import { CAMPAIGN_MIN_AUDIENCE, DOLLAR_LEVERS, LEVER_NAMES } from '../../shared/finops/levers'
import { activeProjectPredicate } from '../db/project-predicates'
import { lineOidSql } from '../reporting/engine/reporting-line-axis'

type Db = PostgresJsDatabase<typeof schema>

export const WHOLE_ORGANISATION = 'Whole organisation'

// why(security): a provisional enrolment stand-in or a person who has left is in no audience, as F1 keeps them out of every FinOps figure.
export const COUNTED_PERSON = sql`NOT t.provisional AND t.is_active`

// why(rls): org_unit paths are unique only per region, so a unit audience is clamped to the unit's own region or another region's subtree joins it.
function inUnit(unitId: SQL, at: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM org_unit au
      JOIN org_unit su ON su.path <@ au.path AND su.region_id = au.region_id
     WHERE au.id = ${unitId}
       AND (au.retired_at IS NULL OR au.retired_at > ${at}::timestamptz)
       AND su.id = t.org_unit_id
       AND t.region_id = au.region_id)`
}

function inRegion(regionId: SQL): SQL {
  return sql`t.region_id = ${regionId}`
}

function inProject(projectId: SQL, at: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM project_assignment pa
     WHERE pa.project_id = ${projectId} AND pa.teammate_id = t.id AND pa.effective @> ${at}::timestamptz)`
}

function inReportingLine(managerOid: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM reporting_line_chain ch
     WHERE ch.ancestor_oid = ${managerOid} AND ch.descendant_oid = ${lineOidSql('t')})`
}

function inAudience(audience: CampaignAudience, at: string): SQL {
  switch (audience.kind) {
    case 'organisation':
      return sql`TRUE`
    case 'region':
      return inRegion(sql`${audience.regionId}::uuid`)
    case 'unit':
      return inUnit(sql`${audience.unitId}::uuid`, at)
    case 'project':
      return inProject(sql`${audience.projectId}::uuid`, at)
    case 'group':
      return inReportingLine(sql`${audience.managerOid}::text`)
  }
}

// why(invariant): membership is today's placement read at the caller's instant, so the baseline and every later window count the same people and a person who moved counts where they are now.
export function audienceMemberIds(audience: CampaignAudience, at: string): SQL {
  return sql`SELECT t.id FROM teammate t WHERE ${COUNTED_PERSON} AND ${inAudience(audience, at)}`
}

function inCampaignAudience(c: string, at: string): SQL {
  const col = (name: string) => sql.raw(`${c}.${name}`)
  return sql`(${col('audience_kind')} = 'organisation'
    OR (${col('audience_kind')} = 'region' AND ${inRegion(col('audience_region_id'))})
    OR (${col('audience_kind')} = 'unit' AND ${inUnit(col('audience_unit_id'), at)})
    OR (${col('audience_kind')} = 'project' AND ${inProject(col('audience_project_id'), at)})
    OR (${col('audience_kind')} = 'group' AND ${inReportingLine(col('audience_group_oid'))}))`
}

export function campaignsContaining(teammateId: string, at: string): SQL {
  return sql`
    SELECT c.id FROM finops_campaign c
     WHERE c.archived_at IS NULL
       AND EXISTS (
         SELECT 1 FROM teammate t
          WHERE t.id = ${teammateId}::uuid AND ${COUNTED_PERSON} AND ${inCampaignAudience('c', at)})`
}

// why(invariant): the audience's size today by the membership rule itself, read from the campaign row named by `c`, so a group figure is shown only while the audience it pools still holds enough people.
export function campaignMemberCount(c: string, at: string): SQL<number> {
  return sql<number>`(SELECT count(*)::int FROM teammate t WHERE ${COUNTED_PERSON} AND ${inCampaignAudience(c, at)})`
}

export interface ResolvedAudience {
  ref: AudienceRef
}

interface TargetRow extends Record<string, unknown> {
  name: string
}

type TargetKind = Exclude<AudienceKind, 'organisation'>

const TARGET_KINDS: readonly TargetKind[] = ['region', 'unit', 'project', 'group']

// why(invariant): one name lookup per kind, given the target's id as SQL, so one audience and a batch of campaign rows are named, and found or not, alike.
function targetNameSql(kind: TargetKind, id: SQL, at: string): SQL {
  switch (kind) {
    case 'region':
      return sql`SELECT r.display_name AS name FROM region r WHERE r.id = ${id}`
    case 'unit':
      return sql`SELECT u.display_name AS name FROM org_unit u
                  WHERE u.id = ${id} AND (u.retired_at IS NULL OR u.retired_at > ${at}::timestamptz)`
    case 'project':
      return sql`SELECT p.code || ' ' || p.display_name AS name FROM project p WHERE p.id = ${id}`
    case 'group':
      return sql`SELECT rl.display_name AS name FROM reporting_line rl WHERE rl.oid = ${id}`
  }
}

function targetSql(audience: CampaignAudience, at: string): SQL | null {
  switch (audience.kind) {
    case 'organisation':
      return null
    case 'region':
      return targetNameSql('region', sql`${audience.regionId}::uuid`, at)
    case 'unit':
      return targetNameSql('unit', sql`${audience.unitId}::uuid`, at)
    case 'project':
      return targetNameSql('project', sql`${audience.projectId}::uuid`, at)
    case 'group':
      return targetNameSql('group', sql`${audience.managerOid}::text`, at)
  }
}

const TARGET_COLUMN: Record<TargetKind, string> = {
  region: 'audience_region_id',
  unit: 'audience_unit_id',
  project: 'audience_project_id',
  group: 'audience_group_oid',
}

function audienceId(audience: CampaignAudience): string | null {
  switch (audience.kind) {
    case 'organisation':
      return null
    case 'region':
      return audience.regionId
    case 'unit':
      return audience.unitId
    case 'project':
      return audience.projectId
    case 'group':
      return audience.managerOid
  }
}

export async function resolveAudience(db: Db, audience: CampaignAudience, at: string): Promise<ResolvedAudience | null> {
  const target = targetSql(audience, at)
  let name = WHOLE_ORGANISATION
  if (target) {
    const [row] = [...(await db.execute<TargetRow>(target))]
    if (!row) return null
    name = row.name
  }
  const [count] = [
    ...(await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM (${audienceMemberIds(audience, at)}) m`)),
  ]
  return { ref: { kind: audience.kind, id: audienceId(audience), name, members: count?.n ?? 0 } }
}

export async function describeAudience(db: Db, audience: CampaignAudience, at: string): Promise<AudienceRef | null> {
  return (await resolveAudience(db, audience, at))?.ref ?? null
}

interface DescribedRow extends Record<string, unknown> {
  id: string
  found: boolean
  name: string
  members: number
}

// why(perf): the audiences of many campaigns are named and counted in one statement, however many there are, with the rules describeAudience applies to one, so a list of campaigns with no stored result reads in a fixed number of statements.
export async function describeCampaignAudiences(
  db: Db,
  campaigns: readonly { id: string; audience: CampaignAudience }[],
  at: string,
): Promise<Map<string, AudienceRef | null>> {
  const out = new Map<string, AudienceRef | null>()
  if (!campaigns.length) return out
  // bounded-by: TARGET_KINDS, the four audience kinds that name a target
  const target = sql.join(
    TARGET_KINDS.map(
      (kind) => sql`SELECT n.name FROM (${targetNameSql(kind, sql.raw(`c.${TARGET_COLUMN[kind]}`), at)}) n WHERE c.audience_kind = ${kind}`,
    ),
    sql` UNION ALL `,
  )
  const rows = await db.execute<DescribedRow>(sql`
    SELECT c.id::text AS id,
           (c.audience_kind = 'organisation' OR t.found IS NOT NULL) AS found,
           CASE WHEN c.audience_kind = 'organisation' THEN ${WHOLE_ORGANISATION}::text ELSE t.name END AS name,
           ${campaignMemberCount('c', at)} AS members
      FROM finops_campaign c
      LEFT JOIN LATERAL (SELECT x.name, TRUE AS found FROM (${target}) x LIMIT 1) t ON TRUE
     WHERE c.id = ANY(${sql.param(campaigns.map((x) => x.id))}::text[]::uuid[])`)
  const byId = new Map([...rows].map((r) => [r.id, r]))
  for (const { id, audience } of campaigns) {
    const r = byId.get(id)
    out.set(
      id,
      r?.found ? { kind: audience.kind, id: audienceId(audience), name: r.name, members: Number(r.members) } : null,
    )
  }
  return out
}

export async function countRestOfOrganisation(db: Db, audience: CampaignAudience, at: string): Promise<number> {
  const [row] = [
    ...(await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM teammate t
       WHERE ${COUNTED_PERSON} AND t.id NOT IN (${audienceMemberIds(audience, at)})`)),
  ]
  return row?.n ?? 0
}

// why(rbac): a campaign's owner can open the FinOps area: an Admin or the holder of an active finops grant, the rule requireFinops applies to a caller.
export const OPENS_FINOPS = sql`(t.role = 'platform-admin' OR EXISTS (
  SELECT 1 FROM report_access_grant g
   WHERE g.teammate_id = t.id AND g.permission = 'finops' AND g.revoked_at IS NULL
     AND (g.expires_at IS NULL OR g.expires_at > now())))`

export async function campaignOptions(
  db: Db,
  at: string,
): Promise<Omit<CampaignOptionsBody, 'clock'>> {
  const [owners, regions, units, projects, groups] = await Promise.all([
    db.execute<{ teammate_id: string; name: string }>(sql`
      SELECT t.id::text AS teammate_id, coalesce(nullif(trim(t.display_name), ''), t.email) AS name
        FROM teammate t
       WHERE ${COUNTED_PERSON} AND ${OPENS_FINOPS}
       ORDER BY 2, 1`),
    db.execute<{ id: string; name: string }>(sql`
      SELECT r.id::text AS id, r.display_name AS name FROM region r ORDER BY 2, 1`),
    db.execute<{ id: string; name: string; region_name: string }>(sql`
      SELECT u.id::text AS id, u.display_name AS name, r.display_name AS region_name
        FROM org_unit u JOIN region r ON r.id = u.region_id
       WHERE u.retired_at IS NULL OR u.retired_at > ${at}::timestamptz
       ORDER BY 3, 2, 1`),
    db.execute<{ id: string; code: string; name: string }>(sql`
      SELECT p.id::text AS id, p.code, p.display_name AS name FROM project p
       WHERE ${activeProjectPredicate('p', at)}
       ORDER BY 2, 1`),
    db.execute<{ oid: string; name: string; people: number }>(sql`
      WITH counted AS MATERIALIZED (
        SELECT ${lineOidSql('t')} AS oid FROM teammate t WHERE ${COUNTED_PERSON}
      )
      SELECT rl.oid, rl.display_name AS name, count(*)::int AS people
        FROM reporting_line rl
        JOIN reporting_line_chain ch ON ch.ancestor_oid = rl.oid
        JOIN counted p ON p.oid = ch.descendant_oid
       GROUP BY rl.oid, rl.display_name
      HAVING count(*) >= ${CAMPAIGN_MIN_AUDIENCE}
       ORDER BY 2, 1`),
  ])
  return {
    owners: [...owners].map((r) => ({ teammateId: r.teammate_id, name: r.name })),
    regions: [...regions].map((r) => ({ id: r.id, name: r.name })),
    units: [...units].map((r) => ({ id: r.id, name: r.name, regionName: r.region_name })),
    projects: [...projects].map((r) => ({ id: r.id, code: r.code, name: r.name })),
    groups: [...groups].map((r) => ({ oid: r.oid, name: r.name, people: r.people })),
    levers: DOLLAR_LEVERS.map((lever) => ({ lever, name: LEVER_NAMES[lever], measures: [...LEVER_MEASURES[lever]] })),
  }
}
