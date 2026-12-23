import { createError, getHeader, type H3Event } from 'h3'
import { eq, sql } from 'drizzle-orm'
import { consola } from 'consola'
import { z } from 'zod'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { finopsCampaign } from '../../drizzle/schema/finops-campaign'
import { recordAuditEvent } from '../db/audit'
import { clientAddress } from '../utils/client-address'
import type { Session } from '../utils/auth'
import { CAMPAIGN_MIN_AUDIENCE } from '../../shared/finops/levers'
import type { ServerClock } from '../../shared/reports/clock'
import type { CampaignAnnotation, CampaignAudience } from '../../shared/finops/campaigns'
import {
  CampaignInput,
  type CampaignPatch,
  validateCampaignShape,
  type AnnotationInput,
  type CampaignShape,
  type CampaignShapeIssue,
} from '../../shared/schemas/finops-campaign'
import { audienceColumns, lockCampaignRow, toCampaignRow, type CampaignRow } from './campaign-rows'
import { COUNTED_PERSON, OPENS_FINOPS, describeAudience } from './campaign-audience'
import { computeInSavepoint, storeCampaignResult } from './campaign-result'

type Db = PostgresJsDatabase<typeof schema>

export interface CampaignWriter {
  teammateId: string
  ipAddress: string | null
  userAgent: string | null
  clock: ServerClock
}

export function campaignWriter(event: H3Event, caller: Session, clock: ServerClock): CampaignWriter {
  return {
    teammateId: caller.teammateId,
    ipAddress: clientAddress(event) ?? null,
    userAgent: getHeader(event, 'user-agent') ?? null,
    clock,
  }
}

// why(invariant): the shape rules (measure fits the lever, decision day after the target checkpoint) answer 422 from validateCampaignShape, so the request bodies are read without them and a malformed body stays a 400.
export const CampaignBody = z.object(CampaignInput.shape)

export type CampaignField = keyof CampaignInput

export const ALWAYS_EDITABLE = ['name', 'ask', 'ownerTeammateId'] as const satisfies readonly CampaignField[]
export const LOCKED_ONCE_STARTED = [
  'lever',
  'measure',
  'target',
  'startDay',
  'decisionDay',
  'audience',
] as const satisfies readonly CampaignField[]
const CAMPAIGN_FIELDS: readonly CampaignField[] = [...ALWAYS_EDITABLE, ...LOCKED_ONCE_STARTED]

const FIELD_WORDS: Record<CampaignField, string> = {
  name: 'name',
  ask: 'ask',
  ownerTeammateId: 'owner',
  lever: 'lever',
  measure: 'measure',
  target: 'target',
  startDay: 'start day',
  decisionDay: 'decision day',
  audience: 'audience',
}

export function campaignStarted(startDay: string, today: string): boolean {
  return startDay <= today
}

export function inputOf(row: CampaignRow): CampaignInput {
  return {
    name: row.name,
    ask: row.ask,
    ownerTeammateId: row.ownerTeammateId,
    lever: row.lever,
    measure: row.measure,
    target: { value: row.targetValue, byDay: row.targetDay },
    startDay: row.startDay,
    decisionDay: row.decisionDay,
    audience: row.audience,
  }
}

export function shapeOf(c: CampaignInput): CampaignShape {
  return {
    lever: c.lever,
    measure: c.measure,
    target: c.target,
    startDay: c.startDay,
    decisionDay: c.decisionDay,
  }
}

function sameAudience(a: CampaignAudience, b: CampaignAudience): boolean {
  return JSON.stringify(audienceColumns(a)) === JSON.stringify(audienceColumns(b))
}

function sameValue<F extends CampaignField>(field: F, a: CampaignInput[F], b: CampaignInput[F]): boolean {
  if (field === 'target') {
    const x = a as CampaignInput['target']
    const y = b as CampaignInput['target']
    return x.value === y.value && x.byDay === y.byDay
  }
  if (field === 'audience') return sameAudience(a as CampaignAudience, b as CampaignAudience)
  return a === b
}

export function changedFields(before: CampaignInput, patch: CampaignPatch): CampaignField[] {
  return CAMPAIGN_FIELDS.filter((f) => {
    const next = patch[f]
    return next !== undefined && !sameValue(f, before[f], next as CampaignInput[typeof f])
  })
}

export function mergePatch(before: CampaignInput, patch: CampaignPatch): CampaignInput {
  const merged: Record<string, unknown> = { ...before }
  for (const f of CAMPAIGN_FIELDS) if (patch[f] !== undefined) merged[f] = patch[f]
  return merged as CampaignInput
}

export interface Refusal {
  status: 409 | 422
  title: string
  detail: string
  issues?: CampaignShapeIssue[]
  fields?: CampaignField[]
}

export type PatchVerdict =
  | { ok: true; merged: CampaignInput; changed: CampaignField[]; started: boolean }
  | ({ ok: false } & Refusal)

const ARCHIVED_REFUSAL: Refusal = {
  status: 409,
  title: 'Campaign archived',
  detail: 'This campaign is archived, so it cannot be changed. Restore it first.',
}

function fieldList(fields: readonly CampaignField[]): string {
  const words = fields.map((f) => FIELD_WORDS[f])
  return words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

export function shapeRefusal(issues: CampaignShapeIssue[]): Refusal {
  return {
    status: 422,
    title: 'Campaign not valid',
    detail: issues.map((i) => i.message).join('; '),
    issues,
  }
}

export function judgePatch(row: CampaignRow, patch: CampaignPatch, today: string): PatchVerdict {
  if (row.archivedAt !== null) return { ok: false, ...ARCHIVED_REFUSAL }
  const before = inputOf(row)
  const changed = changedFields(before, patch)
  const started = campaignStarted(row.startDay, today)
  const locked = started
    ? changed.filter((f) => (LOCKED_ONCE_STARTED as readonly CampaignField[]).includes(f))
    : []
  if (locked.length > 0)
    return {
      ok: false,
      status: 409,
      title: 'Campaign already started',
      detail: `The campaign started on ${row.startDay}, so its ${fieldList(locked)} can no longer change. Its name, ask and owner still can.`,
      fields: locked,
    }
  const merged = mergePatch(before, patch)
  const issues = validateCampaignShape(shapeOf(merged))
  if (issues.length > 0) return { ok: false, ...shapeRefusal(issues) }
  return { ok: true, merged, changed, started }
}

function refuse(r: Refusal | { status: 404; title: string; detail: string }): never {
  throw createError({
    statusCode: r.status,
    statusMessage: r.title,
    data: {
      type: `https://tokenscope.example.com/errors/${r.status === 404 ? 'not-found' : r.status === 409 ? 'conflict' : 'unprocessable'}`,
      title: r.title,
      status: r.status,
      detail: r.detail,
      ...('issues' in r && r.issues ? { issues: r.issues } : {}),
      ...('fields' in r && r.fields ? { fields: r.fields } : {}),
    },
  })
}

function campaignNotFound(): never {
  return refuse({ status: 404, title: 'Not Found', detail: 'That campaign was not found.' })
}

async function assertOwner(db: Db, ownerId: string): Promise<void> {
  const [owner] = [
    ...(await db.execute<{ allowed: boolean }>(sql`
      SELECT (${COUNTED_PERSON} AND ${OPENS_FINOPS}) AS allowed FROM teammate t WHERE t.id = ${ownerId}::uuid LIMIT 1`)),
  ]
  if (owner?.allowed !== true)
    refuse({
      status: 422,
      title: 'Owner not allowed',
      detail: 'The owner must be an active person with FinOps access or an Admin.',
    })
}

async function assertAudience(db: Db, audience: CampaignAudience, at: string): Promise<void> {
  const ref = await describeAudience(db, audience, at)
  if (ref === null)
    refuse({
      status: 422,
      title: 'Audience not found',
      detail: 'That audience was not found: its region, Business Unit, project or manager does not exist.',
    })
  if (ref.members < CAMPAIGN_MIN_AUDIENCE)
    refuse({
      status: 422,
      title: 'Audience too small',
      detail: `The audience has ${ref.members} ${ref.members === 1 ? 'person' : 'people'} today. A campaign needs at least ${CAMPAIGN_MIN_AUDIENCE}, so that no one person's figures can be picked out.`,
    })
}

function campaignValues(c: CampaignInput) {
  return {
    name: c.name,
    ask: c.ask,
    ownerTeammateId: c.ownerTeammateId,
    lever: c.lever,
    measure: c.measure,
    targetValue: String(c.target.value),
    targetDay: c.target.byDay,
    startDay: c.startDay,
    decisionDay: c.decisionDay,
    ...audienceColumns(c.audience),
  }
}

async function lockCampaign(db: Db, id: string): Promise<CampaignRow> {
  return (await lockCampaignRow(db, id)) ?? campaignNotFound()
}

// why(invariant): the write stands when its result cannot be worked out; the campaign is then left with no stored result, which the page works out on reading and the nightly run retries.
async function refreshResult(db: Db, row: CampaignRow, clock: ServerClock): Promise<void> {
  try {
    await storeCampaignResult(db, row.id, await computeInSavepoint(db, row, clock))
  } catch (err) {
    consola.warn('[finops] campaign result not worked out on save', { campaignId: row.id, error: (err as Error).message })
    await db.execute(sql`DELETE FROM finops_campaign_result WHERE campaign_id = ${row.id}::uuid`)
  }
}

function audit(
  w: CampaignWriter,
  eventType: string,
  subjectKind: 'finops-campaign' | 'finops-annotation',
  subjectId: string,
  payload: Record<string, unknown>,
) {
  return {
    eventType,
    actorTeammateId: w.teammateId,
    subjectKind,
    subjectId,
    payload,
    ipAddress: w.ipAddress,
    userAgent: w.userAgent,
  }
}

export async function createCampaign(db: Db, input: CampaignInput, w: CampaignWriter): Promise<{ id: string }> {
  const issues = validateCampaignShape(shapeOf(input))
  if (issues.length > 0) refuse(shapeRefusal(issues))
  await assertOwner(db, input.ownerTeammateId)
  await assertAudience(db, input.audience, w.clock.now)
  const now = new Date(w.clock.now)
  const [stored] = await db
    .insert(finopsCampaign)
    .values({ ...campaignValues(input), createdBy: w.teammateId, createdAt: now, updatedAt: now })
    .returning()
  const row = toCampaignRow(stored!)
  await recordAuditEvent(db, audit(w, 'finops-campaign-created', 'finops-campaign', row.id, { name: row.name }))
  await refreshResult(db, row, w.clock)
  return { id: row.id }
}

export async function updateCampaign(
  db: Db,
  id: string,
  patch: CampaignPatch,
  w: CampaignWriter,
): Promise<{ id: string; changed: CampaignField[] }> {
  const row = await lockCampaign(db, id)
  const verdict = judgePatch(row, patch, w.clock.today)
  if (!verdict.ok) refuse(verdict)
  const { merged, changed, started } = verdict
  if (changed.length === 0) return { id, changed }
  if (changed.includes('ownerTeammateId')) await assertOwner(db, merged.ownerTeammateId)
  if (changed.includes('audience')) await assertAudience(db, merged.audience, w.clock.now)
  const [stored] = await db
    .update(finopsCampaign)
    .set({ ...campaignValues(merged), updatedAt: new Date(w.clock.now) })
    .where(eq(finopsCampaign.id, id))
    .returning()
  const updated = toCampaignRow(stored!)
  await recordAuditEvent(
    db,
    audit(w, 'finops-campaign-changed', 'finops-campaign', id, { name: updated.name, changed }),
  )
  if (!started) await refreshResult(db, updated, w.clock)
  return { id, changed }
}

export async function archiveCampaign(
  db: Db,
  id: string,
  w: CampaignWriter,
): Promise<{ id: string; archivedAt: string }> {
  const row = await lockCampaign(db, id)
  if (row.archivedAt !== null)
    refuse({ status: 409, title: 'Already archived', detail: `This campaign was archived on ${row.archivedAt.slice(0, 10)}.` })
  const at = new Date(w.clock.now)
  await db
    .update(finopsCampaign)
    .set({ archivedAt: at, archivedBy: w.teammateId, updatedAt: at })
    .where(eq(finopsCampaign.id, id))
  await recordAuditEvent(db, audit(w, 'finops-campaign-archived', 'finops-campaign', id, { name: row.name }))
  return { id, archivedAt: at.toISOString() }
}

export async function restoreCampaign(db: Db, id: string, w: CampaignWriter): Promise<{ id: string }> {
  const row = await lockCampaign(db, id)
  if (row.archivedAt === null)
    refuse({ status: 409, title: 'Not archived', detail: 'This campaign is not archived, so there is nothing to restore.' })
  await db
    .update(finopsCampaign)
    .set({ archivedAt: null, archivedBy: null, updatedAt: new Date(w.clock.now) })
    .where(eq(finopsCampaign.id, id))
  await recordAuditEvent(db, audit(w, 'finops-campaign-restored', 'finops-campaign', id, { name: row.name }))
  return { id }
}

interface NoteRow extends Record<string, unknown> {
  id: string
  day: string
  title: string
  note: string | null
  campaign_id: string | null
  created_by: string
  author: string | null
}

export const UNKNOWN_PERSON = 'Unknown person'

export function annotationOf(r: NoteRow): CampaignAnnotation {
  return {
    id: r.id,
    day: r.day,
    title: r.title,
    note: r.note,
    campaignId: r.campaign_id,
    createdBy: { teammateId: r.created_by, name: r.author ?? UNKNOWN_PERSON },
  }
}

async function campaignForNote(db: Db, campaignId: string): Promise<{ name: string }> {
  const [c] = [
    ...(await db.execute<{ name: string; archived: boolean }>(sql`
      SELECT name, archived_at IS NOT NULL AS archived FROM finops_campaign WHERE id = ${campaignId}::uuid FOR SHARE`)),
  ]
  if (!c) refuse({ status: 422, title: 'Campaign not found', detail: 'The note names a campaign that was not found.' })
  if (c.archived) refuse(ARCHIVED_REFUSAL)
  return { name: c.name }
}

export async function addAnnotation(db: Db, input: AnnotationInput, w: CampaignWriter): Promise<CampaignAnnotation> {
  const campaign = input.campaignId === null ? null : await campaignForNote(db, input.campaignId)
  const [row] = [
    ...(await db.execute<NoteRow>(sql`
      WITH a AS (
        INSERT INTO finops_annotation (day, title, note, campaign_id, created_by, created_at)
        VALUES (${input.day}::date, ${input.title}, ${input.note ?? null}, ${input.campaignId}::uuid,
                ${w.teammateId}::uuid, ${w.clock.now}::timestamptz)
        RETURNING id, day, title, note, campaign_id, created_by)
      SELECT a.id::text AS id, a.day::text AS day, a.title, a.note, a.campaign_id::text AS campaign_id,
             a.created_by::text AS created_by, coalesce(nullif(trim(t.display_name), ''), t.email) AS author
        FROM a LEFT JOIN teammate t ON t.id = a.created_by`)),
  ]
  const note = annotationOf(row!)
  await recordAuditEvent(
    db,
    audit(w, 'finops-annotation-added', 'finops-annotation', note.id, {
      title: note.title,
      ...(campaign ? { campaignName: campaign.name } : {}),
    }),
  )
  return note
}

// why(invariant): the note is locked, then its campaign is locked and rechecked as a new note's is (campaignForNote), so an archive and this removal serialize and a note is never removed from a campaign archived while the removal ran.
export async function removeAnnotation(db: Db, id: string, w: CampaignWriter): Promise<{ id: string; removed: true }> {
  const [note] = [
    ...(await db.execute<{ title: string; campaign_id: string | null }>(sql`
      SELECT a.title, a.campaign_id::text AS campaign_id
        FROM finops_annotation a
       WHERE a.id = ${id}::uuid
         FOR UPDATE`)),
  ]
  if (!note) refuse({ status: 404, title: 'Not Found', detail: 'That note was not found.' })
  const campaign = note.campaign_id === null ? null : await campaignForNote(db, note.campaign_id)
  await db.execute(sql`DELETE FROM finops_annotation WHERE id = ${id}::uuid`)
  await recordAuditEvent(
    db,
    audit(w, 'finops-annotation-removed', 'finops-annotation', id, {
      title: note.title,
      ...(campaign ? { campaignName: campaign.name } : {}),
    }),
  )
  return { id, removed: true }
}
