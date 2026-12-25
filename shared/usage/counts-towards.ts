import { z } from 'zod'
import { allocateCents } from './allocate-cents'
import { NOT_BROKEN_DOWN_ROW_LABEL, OWN_NO_PROJECT_LABEL } from '../reports/vocabulary'

export const COUNTS_TOWARDS_BASES = [
  'own-tag',
  'own-repo',
  'before-basis',
  'own-none',
  'own-default',
  'assigned',
  'none',
] as const
export type CountsTowardsBasis = (typeof COUNTS_TOWARDS_BASES)[number]

export const CountsTowardsPart = z.object({
  basis: z.enum(COUNTS_TOWARDS_BASES),
  project_id: z.string().nullable(),
  project_code: z.string().nullable(),
  project_display_name: z.string().nullable(),
  project_ended: z.boolean(),
  pct: z.number(),
})
export type CountsTowardsPart = z.infer<typeof CountsTowardsPart>

export const CountsTowards = z.object({
  parts: z.array(CountsTowardsPart),
  frozen_project: z.object({ code: z.string(), display_name: z.string().nullable() }).nullable(),
})
export type CountsTowards = z.infer<typeof CountsTowards>

export interface CountsTowardsWeighted extends Omit<CountsTowardsPart, 'pct'> {
  weight: number
}

const ORDER: Record<CountsTowardsBasis, number> = {
  'own-tag': 0,
  'own-repo': 0,
  'before-basis': 1,
  'own-default': 2,
  assigned: 3,
  'own-none': 4,
  none: 5,
}

export function toCountsTowardsParts(weighted: readonly CountsTowardsWeighted[]): CountsTowardsPart[] {
  const live = weighted.filter((w) => Number.isFinite(w.weight) && w.weight > 0)
  const total = live.reduce((a, w) => a + w.weight, 0)
  if (live.length === 0 || total <= 0) return []
  const pcts = allocateCents(
    live.map((w) => w.weight / total),
    1,
  ).map((v) => Math.round(v * 100))
  const parts = live.map(({ weight: _weight, ...rest }, i) => ({ ...rest, pct: pcts[i]! }))
  const sorted = parts.sort(
    (a, b) =>
      b.pct - a.pct ||
      ORDER[a.basis] - ORDER[b.basis] ||
      (a.project_code ?? '').localeCompare(b.project_code ?? '', 'en'),
  )
  const shown = sorted.filter((p) => p.pct > 0)
  return shown.length > 0 ? shown : sorted.slice(0, 1)
}

export function countsTowardsName(part: CountsTowardsPart): string {
  if (part.basis === 'own-none') return OWN_NO_PROJECT_LABEL
  if (part.basis === 'none') return NOT_BROKEN_DOWN_ROW_LABEL
  return part.project_display_name || part.project_code || 'A project'
}

export function countsTowardsChip(basis: CountsTowardsBasis): string | null {
  switch (basis) {
    case 'own-tag':
      return 'you tagged'
    case 'own-repo':
      return 'from the repo'
    case 'before-basis':
      return 'tagged earlier'
    case 'own-none':
      return 'your answer'
    case 'own-default':
      return 'your default'
    case 'assigned':
      return 'assigned'
    default:
      return null
  }
}

export function countsTowardsWhy(basis: CountsTowardsBasis): string {
  switch (basis) {
    case 'own-tag':
      return 'You put this here yourself.'
    case 'own-repo':
      return 'The repository, or the project the session was started on, put this here. Anything you tag yourself goes where you put it.'
    case 'before-basis':
      return 'Tagged before TokenScope recorded how usage got its project.'
    case 'own-none':
      return 'You said this is not on a project. Your answer overrides your default project and any assignment.'
    case 'own-default':
      return 'Your default project placed this. Anything you tag yourself goes where you put it.'
    case 'assigned':
      return 'An assignment placed this. Anything you tag yourself goes where you put it.'
    default:
      return 'Nothing places this on a project yet.'
  }
}

export function countsTowardsLine(ct: CountsTowards): string {
  const single = ct.parts.length === 1
  return ct.parts
    .map((p) => {
      const chip = countsTowardsChip(p.basis)
      return `${single ? '' : `${p.pct}% `}${countsTowardsName(p)}${chip ? ` (${chip})` : ''}`
    })
    .join(', ')
}

export function countsTowardsFrozenReason(ct: CountsTowards | null | undefined): string | null {
  if (!ct?.frozen_project) return null
  const name = ct.frozen_project.display_name || ct.frozen_project.code
  return ct.parts.some((p) => p.basis === 'none')
    ? `Part of this counts towards ${name}, which has ended; the rest can't be changed.`
    : `This counts towards ${name}, which has ended, so it can't be changed.`
}

export interface TagSaveResult {
  note: string | null
}

export function keptOnEndedNote(
  kept: number,
  opts: { unit?: 'item' | 'day'; projectCode?: string | null } = {},
): string | null {
  if (!Number.isFinite(kept) || kept <= 0) return null
  const what = opts.unit === 'day' ? (kept === 1 ? ' day' : ' days') : ''
  return `${kept}${what} kept: on a budget that has ended${opts.projectCode ? ` (${opts.projectCode})` : ''}`
}
