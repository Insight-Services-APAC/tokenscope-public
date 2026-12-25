import { toolLabel } from '#shared/usage/surface'
import { AI_TOOL_LABEL, aiToolClassOf } from '#shared/usage/me-ai-budget'
import { monthShort } from '#shared/format/month-words'
import {
  SESSIONS_CHANGE_MAX,
  type ChangeSkipped,
  type MySessionRow,
  type SessionChangesBody,
  type SessionChangesResponse,
  type SessionRef,
} from '#shared/schemas/my-month'
import { apiErrorDetail } from '../../composables/useApiError'

export const NOT_FOR_A_PROJECT = 'none'

export interface Option {
  value: string
  label: string
}

export interface Outcome {
  changed: SessionRef[]
  skipped: Array<SessionRef & { reason: ChangeSkipped }>
  failed: string | null
}

export const refKey = (r: SessionRef): string => `${r.source}:${r.id}`

const bare = ({ source, id }: SessionRef): SessionRef => ({ source, id })

async function inChunks(
  url: string,
  items: readonly SessionRef[],
  body: (chunk: SessionRef[]) => Record<string, unknown>,
  onProgress?: (done: number, of: number) => void,
): Promise<Outcome> {
  const out: Outcome = { changed: [], skipped: [], failed: null }
  for (let i = 0; i < items.length; i += SESSIONS_CHANGE_MAX) {
    if (items.length > SESSIONS_CHANGE_MAX) onProgress?.(i, items.length)
    try {
      const res = await $fetch<SessionChangesResponse>(url, { method: 'POST', body: body(items.slice(i, i + SESSIONS_CHANGE_MAX).map(bare)) })
      out.changed.push(...res.changed.map(bare))
      out.skipped.push(...res.skipped)
    } catch (err) {
      out.failed = apiErrorDetail(err, 'That did not work.')
      break
    }
  }
  return out
}

export const applyChanges = (
  items: readonly SessionRef[],
  set: SessionChangesBody['set'],
  opts: { onlyUnset?: boolean; onProgress?: (done: number, of: number) => void } = {},
): Promise<Outcome> =>
  inChunks('/api/v1/me/sessions/changes', items, (chunk) => ({ items: chunk, set, ...(opts.onlyUnset ? { only_unset: true } : {}) }), opts.onProgress)

export const undoChanges = (items: readonly SessionRef[]): Promise<Outcome> =>
  inChunks('/api/v1/me/sessions/changes/undo', items, (chunk) => ({ items: chunk }))

const SKIPPED: Record<ChangeSkipped, string> = {
  archived: 'the day is archived',
  'ended-project': 'on a project that has ended',
  'not-member': 'I am not on that project',
  'not-yours': 'not mine to change',
  'set-by-you-in-part': 'partly set by me already',
  'not-taggable': 'cannot be labelled',
  'changed-since': 'answered somewhere else since',
}

export function skippedText(skipped: Outcome['skipped'], verb = 'changed'): string {
  if (!skipped.length) return ''
  const by = new Map<ChangeSkipped, number>()
  for (const s of skipped) by.set(s.reason, (by.get(s.reason) ?? 0) + 1)
  const why = [...by].map(([reason, n]) => (by.size > 1 ? `${SKIPPED[reason]} (${n})` : SKIPPED[reason])).join(', ')
  return `${skipped.length} not ${verb}: ${why}.`
}

export const count = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`

export const itemNoun = (items: readonly SessionRef[]): string => (items.every((i) => i.source !== 'provider-day') ? 'session' : 'item')

const dayWords = (day: string): string => `${Number(day.slice(8, 10))} ${monthShort(Number(day.slice(5, 7)))}`

// why(invariant): a day bucket is already a UTC name, so it is read from its own text and never converted.
export function daySpan(first: string, last: string): string {
  if (first === last) return dayWords(first)
  return first.slice(0, 7) === last.slice(0, 7) ? `${Number(first.slice(8, 10))} to ${dayWords(last)}` : `${dayWords(first)} to ${dayWords(last)}`
}

export const toolWords = (tool: string): string => {
  const own = toolLabel(tool)
  return own === tool ? AI_TOOL_LABEL[aiToolClassOf(tool)] : own
}

export const LOCKED: Record<NonNullable<MySessionRow['locked']>, string> = {
  archived: 'Archived, so it cannot change',
  'ended-project': 'On a project that has ended',
  'not-member': 'On a project I have left',
  'not-taggable': 'Cannot be labelled',
}

export function withOption(options: readonly Option[], extra: Option | null): Option[] {
  return extra && !options.some((o) => o.value === extra.value) ? [...options, extra] : [...options]
}

export const kindValue = (options: readonly Option[], label: string): string =>
  options.find((o) => o.value.toLowerCase() === label.toLowerCase())?.value ?? label
