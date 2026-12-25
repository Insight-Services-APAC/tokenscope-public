import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { isProjectAdmin } from '../auth/project-authority'
import { isProjectManager } from '../auth/org-roles'
import { lockProjectRowAt } from './last-manager'
import { parseRepoRef, DEFAULT_REPO_HOST } from '../../shared/projects/repo-fingerprint'
import type { RepoBinding } from '../../shared/projects/repo-binding'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface BindingActor {
  teammateId: string
  ipAddress?: string | null
  userAgent?: string | null
  actorSystem?: string | null
}

interface BindingRow extends Record<string, unknown> {
  id: string
  project_id: string
  project_code: string
  repository: string | null
  host: string
  fingerprint: string
  bound_at: string
  bound_by_name: string | null
}

const ISO = sql.raw(`to_char(m.effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`)

// why(invariant): a binding made from Home knows only the fingerprint, so it carries this placeholder provider and no name until someone binds the same repository by name, which fills both.
const NAMELESS_PROVIDER = 'unknown'

// why(invariant): repo_provider holds 'github' for github.com and the host itself for any other, as before; the fingerprint, not this column, is what a repository is matched on.
const providerOf = (host: string): string => (host === DEFAULT_REPO_HOST ? 'github' : host)
const hostOf = (provider: string): string => (provider.toLowerCase() === 'github' ? DEFAULT_REPO_HOST : provider)

function toBinding(r: BindingRow): RepoBinding {
  return {
    id: r.id,
    repository: r.repository,
    host: r.host,
    bound_at: r.bound_at,
    bound_by_name: r.bound_by_name,
  }
}

function problem(status: 400 | 403 | 404 | 409, title: string, detail: string) {
  return createError({
    statusCode: status,
    statusMessage: title,
    data: {
      type: `https://tokenscope.example.com/errors/${status === 409 ? 'conflict' : status === 404 ? 'not-found' : status === 403 ? 'forbidden' : 'validation'}`,
      title,
      status,
      detail,
    },
  })
}

const SELECT = sql`
  SELECT m.id::text AS id, m.project_id::text AS project_id, p.code AS project_code,
         m.repo_full_name AS repository, m.repo_provider AS host, m.repo_fingerprint AS fingerprint,
         ${ISO} AS bound_at, COALESCE(NULLIF(btrim(t.display_name), ''), t.email) AS bound_by_name
    FROM repo_project_map m
    JOIN project p ON p.id = m.project_id
    LEFT JOIN teammate t ON t.id = m.bound_by`

// why(rbac): the caller has already passed the project's manager-or-admin check; this reads only the one project's live bindings, so the list is scoped by project_id in the SQL.
export async function listRepoBindings(tx: Tx, projectId: string): Promise<RepoBinding[]> {
  const rows = await tx.execute<BindingRow>(sql`
    ${SELECT}
    WHERE m.project_id = ${projectId}::uuid AND m.effective_to IS NULL AND m.repo_fingerprint IS NOT NULL
    ORDER BY m.effective_from DESC, m.repo_full_name`)
  return [...rows].map((r) => toBinding({ ...r, host: hostOf(r.host) }))
}

// why(invariant): binding changes to one repository run one at a time (transaction-scoped lock on its fingerprint), so a bind that waited sees the unbind that committed first and cannot be written to overlap it.
async function lockFingerprint(tx: Tx, fingerprint: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('repo-binding:' || ${fingerprint}, 0))`)
}

// why(invariant): a binding starts no earlier than the latest end this repository has had, so two projects' histories never overlap and no month can be credited to a project that did not own it for all of it.
async function startAfterLastEnd(tx: Tx, fingerprint: string, at: string): Promise<string> {
  const rows = await tx.execute<{ at: string }>(sql`
    SELECT GREATEST(${at}::timestamptz, COALESCE(max(effective_to), '-infinity'::timestamptz))::text AS at
      FROM repo_project_map WHERE repo_fingerprint = ${fingerprint}`)
  return [...rows][0]!.at
}

async function liveByFingerprint(tx: Tx, fingerprint: string): Promise<BindingRow | undefined> {
  const rows = await tx.execute<BindingRow>(sql`${SELECT} WHERE m.repo_fingerprint = ${fingerprint} AND m.effective_to IS NULL LIMIT 1`)
  return [...rows][0]
}

export interface BindResult {
  created: boolean
  binding: RepoBinding
}

interface BindTarget {
  fingerprint: string
  named: { host: string; owner: string; name: string } | null
}

// why(invariant): one live binding per repository across the whole instance; the project that already holds it is named so its manager (or an admin) can remove it first, and nothing is rebound silently. A repeat by the same project returns it unchanged, and fills in the name when the first bind came from Home without one.
async function bindTarget(tx: Tx, args: { projectId: string; actor: BindingActor; at: string; memberOnly?: boolean }, target: BindTarget): Promise<BindResult> {
  await lockFingerprint(tx, target.fingerprint)
  const existing = await liveByFingerprint(tx, target.fingerprint)
  if (existing) return await sameOrConflict(tx, existing, args, target)
  if (args.memberOnly && !(await reportedByOwnSession(tx, args.actor.teammateId, target.fingerprint))) {
    throw problem(
      403,
      'None of your sessions is from this repository',
      'You can bind a repository once one of your own TokenScope sessions has reported it. Run a session in that repository and try again, or ask a manager of this project or an admin to bind it.',
    )
  }
  const startsAt = await startAfterLastEnd(tx, target.fingerprint, args.at)

  const code = await projectCodeOf(tx, args.projectId)
  const fullName = target.named ? `${target.named.owner}/${target.named.name}` : null
  const provider = target.named ? providerOf(target.named.host) : NAMELESS_PROVIDER
  const inserted = await tx.execute<{ id: string }>(sql`
    INSERT INTO repo_project_map (repo_provider, repo_full_name, project_id, effective_from, source, is_pinned, repo_fingerprint, bound_by)
    VALUES (${provider}, ${fullName}, ${args.projectId}::uuid, ${startsAt}::timestamptz, 'manual', TRUE, ${target.fingerprint}, ${args.actor.teammateId}::uuid)
    ON CONFLICT DO NOTHING
    RETURNING id::text AS id`)
  if ([...inserted].length === 0) {
    const raced = await liveByFingerprint(tx, target.fingerprint)
    if (raced) return await sameOrConflict(tx, raced, args, target)
    throw problem(409, 'Could not bind the repository', 'Another change to this repository ran at the same moment. Try again.')
  }
  await recordAuditEvent(tx, {
    eventType: 'project-repo-bound',
    actorTeammateId: args.actor.teammateId,
    actorSystem: args.actor.actorSystem ?? null,
    subjectKind: 'project',
    subjectId: args.projectId,
    payload: { project_code: code, repository: fullName, host: target.named?.host ?? null, fingerprint: target.fingerprint },
    ipAddress: args.actor.ipAddress ?? null,
    userAgent: args.actor.userAgent ?? null,
  })
  const row = await liveByFingerprint(tx, target.fingerprint)
  return { created: true, binding: toBinding({ ...row!, host: target.named?.host ?? hostOf(row!.host) }) }
}

async function reportedByOwnSession(tx: Tx, teammateId: string, fingerprint: string): Promise<boolean> {
  const rows = await tx.execute<{ ok: boolean }>(sql`
    SELECT TRUE AS ok
      FROM session_instance_report sir
      JOIN instance_attestation ia ON ia.instance_id = sir.instance_id
     WHERE ia.teammate_id = ${teammateId}::uuid AND sir.repo_fingerprint = ${fingerprint}
     LIMIT 1`)
  return [...rows].length > 0
}

export async function bindRepository(
  tx: Tx,
  args: { projectId: string; repository: string; actor: BindingActor; at: string; memberOnly?: boolean },
): Promise<BindResult> {
  const ref = parseRepoRef(args.repository)
  if (!ref) {
    throw problem(400, 'Not a repository', 'Give a repository as owner/name or as its git URL, for example acme/web-app or https://github.com/acme/web-app.')
  }
  return await bindTarget(tx, args, { fingerprint: ref.fingerprint, named: { host: ref.host, owner: ref.owner, name: ref.name } })
}

// why(invariant): Home knows a repository only by the fingerprint the plugin sent, so this binds with no name; the same one-live-binding rules apply as for a named bind.
export async function bindRepositoryByFingerprint(
  tx: Tx,
  args: { projectId: string; fingerprint: string; actor: BindingActor; at: string },
): Promise<BindResult> {
  if (!/^[0-9a-f]{64}$/.test(args.fingerprint)) throw problem(400, 'Not a repository', 'The repository reference is not valid.')
  return await bindTarget(tx, args, { fingerprint: args.fingerprint, named: null })
}

async function sameOrConflict(tx: Tx, existing: BindingRow, args: { projectId: string; actor: BindingActor }, target: BindTarget): Promise<BindResult> {
  const { projectId, actor } = args
  if (existing.project_id === projectId) {
    if (existing.repository === null && target.named) {
      const fullName = `${target.named.owner}/${target.named.name}`
      const updated = await tx.execute<{ id: string }>(sql`
        UPDATE repo_project_map SET repo_full_name = ${fullName}, repo_provider = ${providerOf(target.named.host)}
         WHERE id = ${existing.id}::uuid AND repo_full_name IS NULL
        RETURNING id::text AS id`)
      if ([...updated].length > 0) {
        await recordAuditEvent(tx, {
          eventType: 'project-repo-bound',
          actorTeammateId: actor.teammateId,
          actorSystem: actor.actorSystem ?? null,
          subjectKind: 'project',
          subjectId: projectId,
          payload: { project_code: existing.project_code, repository: fullName, host: target.named.host, fingerprint: target.fingerprint, named_only: true },
          ipAddress: actor.ipAddress ?? null,
          userAgent: actor.userAgent ?? null,
        })
      }
      const named = await liveByFingerprint(tx, target.fingerprint)
      return { created: false, binding: toBinding({ ...(named ?? existing), host: target.named.host }) }
    }
    return { created: false, binding: toBinding({ ...existing, host: hostOf(existing.host) }) }
  }
  throw problem(
    409,
    'Repository already bound',
    `${existing.repository ?? 'This repository'} is already bound to project ${existing.project_code}. A manager of ${existing.project_code} or an admin can remove that binding first.`,
  )
}

// why(rbac): the binding is looked up by id AND project, so a manager of one project can never remove another project's binding by guessing its id; the project check has already passed for args.projectId.
export async function unbindRepository(
  tx: Tx,
  args: { projectId: string; bindingId?: string; repository?: string; actor: BindingActor; at: string },
): Promise<RepoBinding> {
  let live: BindingRow | undefined
  if (args.bindingId) {
    const fp = await tx.execute<{ fingerprint: string | null }>(sql`
      SELECT repo_fingerprint AS fingerprint FROM repo_project_map WHERE id = ${args.bindingId}::uuid AND project_id = ${args.projectId}::uuid`)
    const known = [...fp][0]?.fingerprint
    if (known) await lockFingerprint(tx, known)
    const rows = await tx.execute<BindingRow>(sql`
      ${SELECT} WHERE m.id = ${args.bindingId}::uuid AND m.project_id = ${args.projectId}::uuid AND m.effective_to IS NULL LIMIT 1`)
    live = [...rows][0]
  } else {
    const ref = parseRepoRef(args.repository)
    if (!ref) throw problem(400, 'Not a repository', 'Give a repository as owner/name or as its git URL.')
    await lockFingerprint(tx, ref.fingerprint)
    const found = await liveByFingerprint(tx, ref.fingerprint)
    live = found && found.project_id === args.projectId ? found : undefined
  }
  const code = await projectCodeOf(tx, args.projectId)
  if (!live) throw problem(404, 'Binding not found', 'This repository is not bound to this project.')
  const closed = await tx.execute<{ id: string }>(sql`
    UPDATE repo_project_map
       SET effective_to = GREATEST(${args.at}::timestamptz, effective_from), unbound_by = ${args.actor.teammateId}::uuid
     WHERE id = ${live.id}::uuid AND effective_to IS NULL
    RETURNING id::text AS id`)
  if ([...closed].length === 0) throw problem(404, 'Binding not found', 'This repository is not bound to this project.')
  await recordAuditEvent(tx, {
    eventType: 'project-repo-unbound',
    actorTeammateId: args.actor.teammateId,
    actorSystem: args.actor.actorSystem ?? null,
    subjectKind: 'project',
    subjectId: args.projectId,
    payload: { project_code: code, repository: live.repository, host: hostOf(live.host), fingerprint: live.fingerprint },
    ipAddress: args.actor.ipAddress ?? null,
    userAgent: args.actor.userAgent ?? null,
  })
  return toBinding({ ...live, host: hostOf(live.host) })
}

async function projectCodeOf(tx: Tx, projectId: string): Promise<string> {
  const rows = await tx.execute<{ code: string }>(sql`SELECT code FROM project WHERE id = ${projectId}::uuid`)
  return [...rows][0]?.code ?? ''
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// why(rbac): "bind for everyone" is open to a project's members because binding only ever claims an unbound repository (a bound one is refused naming its project) and places only members' own work; changing or removing a binding stays with managers and admins.
export async function isProjectMember(tx: Tx, teammateId: string, projectId: string, at: string): Promise<boolean> {
  const rows = await tx.execute<{ ok: boolean }>(sql`
    SELECT TRUE AS ok FROM project_assignment
     WHERE project_id = ${projectId}::uuid AND teammate_id = ${teammateId}::uuid AND effective @> ${at}::timestamptz
     LIMIT 1`)
  return [...rows].length > 0
}

// why(rbac): the assistant's tools get the routes' check on the same primitives, run at the instant AFTER the project row lock (returned as `at` and used for the write) so a manager removed while waiting is refused; role and region are read again because they can be lowered after consent, and an unknown project and one the caller may not manage give the same refusal.
export async function resolveManagedProject(
  tx: Tx,
  args: { teammateId: string; project: string; at: string; allowMember?: boolean },
): Promise<{ id: string; code: string; at: string; memberOnly: boolean }> {
  const refusal = () =>
    problem(
      404,
      'Project not found',
      args.allowMember ? 'No such project, or you are not a member of it.' : 'No such project, or you are not its manager or an admin of its region.',
    )
  const ref = args.project.trim()
  const found = await tx.execute<{ id: string; code: string; region_id: string }>(sql`
    SELECT id::text AS id, code, region_id::text AS region_id FROM project
     WHERE ${UUID.test(ref) ? sql`id = ${ref}::uuid` : sql`lower(code) = lower(${ref})`} LIMIT 1`)
  const project = [...found][0]
  if (!project) throw refusal()
  const me = await tx.execute<{ role: string; region_id: string; is_active: boolean }>(sql`
    SELECT role, region_id::text AS region_id, is_active FROM teammate WHERE id = ${args.teammateId}::uuid LIMIT 1`)
  const row = [...me][0]
  if (!row || !row.is_active) throw refusal()
  const at = await lockProjectRowAt(tx as unknown as Parameters<typeof lockProjectRowAt>[0], project.id, args.at)
  const runs =
    isProjectAdmin({ role: row.role, regionId: row.region_id } as Parameters<typeof isProjectAdmin>[0], project.region_id) ||
    (await isProjectManager(tx as unknown as Parameters<typeof isProjectManager>[0], args.teammateId, project.id, at))
  const ok = runs || (args.allowMember === true && (await isProjectMember(tx, args.teammateId, project.id, at)))
  if (!ok) throw refusal()
  return { id: project.id, code: project.code, at, memberOnly: !runs }
}
