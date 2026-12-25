import { z } from 'zod'
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server'
import { ACTIVITY_LABEL_MAX, PROJECT_NAME_MAX, displayText } from '../../shared/schemas/display-text'
import { BU_LABEL } from '../../shared/reports/vocabulary'
import { isRealUtcDay } from '../../shared/schemas/activity'
import { ProjectRequestBody } from '../projects/schemas'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'

export type FormMode = 'form' | 'url' | 'none'

export interface ClientForms {
  form: boolean
  url: boolean
}

const FIRST_MODERN_VERSION = '2026-07-28'

export function clientForms(envelope: Record<string, unknown> | undefined): ClientForms {
  const none = { form: false, url: false }
  const version = envelope?.[PROTOCOL_VERSION_META_KEY]
  if (typeof version !== 'string' || version < FIRST_MODERN_VERSION) return none
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown; url?: unknown } } | undefined
  const el = caps?.elicitation
  if (el === undefined || el === null || typeof el !== 'object') return none
  return { form: el.form !== undefined || el.url === undefined, url: el.url !== undefined }
}

export function pickFormMode(forms: ClientForms, urlAvailable: boolean): FormMode {
  if (forms.form) return 'form'
  if (forms.url && urlAvailable) return 'url'
  return 'none'
}

export const CHOICE_NONE = 'none'
export const CHOICE_REQUEST = 'request'
export const MAX_ACTIVITY_CHOICES = 50

export interface NamedChoice {
  id: string
  name: string
}

export function buildTagFormSchema(budgets: readonly NamedChoice[], activities: readonly string[]) {
  const properties: Record<string, unknown> = {
    budget: {
      type: 'string',
      title: 'Budget',
      description: 'The budget this session should bill to.',
      oneOf: [
        ...budgets.map((b) => ({ const: b.id, title: b.name })),
        { const: CHOICE_NONE, title: 'Not on a project' },
        { const: CHOICE_REQUEST, title: 'Not listed: request a new budget' },
      ],
    },
  }
  if (activities.length > 0) {
    properties['activity'] = {
      type: 'string',
      title: 'Activity (optional)',
      oneOf: activities.slice(0, MAX_ACTIVITY_CHOICES).map((a) => ({ const: a, title: a })),
    }
  }
  return { type: 'object' as const, properties, required: ['budget'] }
}

export const TagFormAnswer = z.object({
  budget: z.string().min(1).max(64),
  activity: displayText(ACTIVITY_LABEL_MAX, { trim: true }).optional(),
})

export const CONFIRM_MOVE_SCHEMA = {
  type: 'object' as const,
  properties: {
    // why(invariant): a choice, not a checkbox: Claude Code draws a boolean as "✓ title ☐", and the ✓ reads as ticked
    confirm: {
      type: 'string',
      title: 'Move this spend',
      oneOf: [
        { const: 'move', title: 'Move' },
        { const: 'leave', title: 'Leave where it is' },
      ],
      default: 'move',
    },
  },
  required: ['confirm'],
}

export const ConfirmMoveAnswer = z.object({ confirm: z.enum(['move', 'leave']) })

export interface MoveSourceFacts {
  project_id: string | null
  display_name: string | null
  usd: string
  credits: string
  unpriced?: boolean
}

export interface MovePreviewFacts {
  to: { display_name: string } | null
  sources: readonly MoveSourceFacts[]
  moves_off_budget: boolean
}

// why(invariant): what the person confirmed, source by source, in the stored decimal text; the signed state carries it and a changed source asks again.
export interface ConfirmedSource {
  p: string | null
  u: string
  c: string
}

// why(invariant): a negative correction moves money as much as a positive one, so any nonzero amount counts as a movement.
const moves = (n: string): boolean => Number(n) !== 0

const sourceMoves = (s: MoveSourceFacts): boolean => moves(s.usd) || moves(s.credits) || s.unpriced === true

// why(invariant): with no price for some of it the dollars are a floor, rounded down, and no dollars at all is unknown, never $0.
function sourceAmount(s: MoveSourceFacts): string {
  if (!s.unpriced) return describeAmount({ amount_usd: Number(s.usd), credits: Number(s.credits) })
  const floor = codexLowerBoundUsd(Number(s.usd))
  const priced = [...(floor > 0 ? [`at least ${formatUsd(floor)}`] : []), ...(moves(s.credits) ? [formatCredits(Number(s.credits))] : [])]
  return priced.length > 0 ? priced.join(' and ') : 'usage with no price yet'
}

export function needsMoveConfirmation(p: MovePreviewFacts): boolean {
  return p.moves_off_budget && p.sources.some(sourceMoves)
}

export function formatUsd(n: number): string {
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  if (abs > 0 && abs < 0.01) return `${sign}<$0.01`
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatCredits(n: number): string {
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  if (abs > 0 && abs < 0.01) return `${sign}<0.01 credits`
  const shown = abs.toLocaleString('en-US', { maximumFractionDigits: 2 })
  return `${sign}${shown} ${shown === '1' ? 'credit' : 'credits'}`
}

export function describeAmount(p: { amount_usd: number; credits: number }): string {
  const parts: string[] = []
  if (p.amount_usd !== 0) parts.push(formatUsd(p.amount_usd))
  if (p.credits !== 0) parts.push(formatCredits(p.credits))
  return parts.length > 0 ? parts.join(' and ') : formatUsd(0)
}

function joinList(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

export function describeMove(p: MovePreviewFacts): string {
  const parts = p.sources
    .filter(sourceMoves)
    .map((s) => `${sourceAmount(s)} ${s.project_id ? `from ${s.display_name ?? 'a budget'}` : 'unallocated'}`)
  return `This moves ${joinList(parts)} to ${p.to ? p.to.display_name : 'no project'}. Choose Move to move it.`
}

export function toConfirmedSources(sources: readonly MoveSourceFacts[]): ConfirmedSource[] {
  return sources.map((s) => ({ p: s.project_id, u: s.usd, c: s.credits }))
}

// why(invariant): exact decimal text compared after dropping trailing zeros; never a rounded display value.
export function canonicalDecimal(t: string): string {
  return t.includes('.') ? t.replace(/0+$/, '').replace(/\.$/, '') : t
}

export function sameSources(confirmed: readonly ConfirmedSource[], current: readonly MoveSourceFacts[]): boolean {
  if (confirmed.length !== current.length) return false
  const byProject = new Map(confirmed.map((c) => [c.p ?? '', c]))
  if (byProject.size !== confirmed.length) return false
  return current.every((s) => {
    const c = byProject.get(s.project_id ?? '')
    return c !== undefined && canonicalDecimal(c.u) === canonicalDecimal(s.usd) && canonicalDecimal(c.c) === canonicalDecimal(s.credits)
  })
}

export const PROJECT_TYPE_CHOICES = [
  { const: 'billable', title: 'Billable' },
  { const: 'pursuit', title: 'Pursuit' },
  { const: 'internal', title: 'Internal' },
] as const

export const REQUEST_FIELDS = [
  'display_name',
  'type',
  'cost_owning_unit_id',
  'budget_usd',
  'budget_from',
  'budget_to',
  'justification',
] as const

export type RequestField = (typeof REQUEST_FIELDS)[number]

export interface RequestFields {
  display_name?: string
  type?: string
  cost_owning_unit_id?: string
  budget_usd?: string
  budget_from?: string
  budget_to?: string
  justification?: string
  suggested_code?: string
}

export function missingRequestFields(f: RequestFields): RequestField[] {
  return REQUEST_FIELDS.filter((k) => (f[k] ?? '').trim() === '')
}

export function buildRequestFormSchema(units: readonly NamedChoice[], defaults: RequestFields = {}) {
  const unitIds = new Set(units.map((u) => u.id))
  const withDefault = <T extends Record<string, unknown>>(schema: T, key: keyof RequestFields, valid = true) => {
    const v = defaults[key]
    return v !== undefined && v !== '' && valid ? { ...schema, default: v } : schema
  }
  const properties = {
    display_name: withDefault({ type: 'string', title: 'Project name', minLength: 1, maxLength: PROJECT_NAME_MAX }, 'display_name'),
    type: withDefault(
      { type: 'string', title: 'Type', oneOf: PROJECT_TYPE_CHOICES.map((c) => ({ ...c })) },
      'type',
      PROJECT_TYPE_CHOICES.some((c) => c.const === defaults.type),
    ),
    cost_owning_unit_id: withDefault(
      { type: 'string', title: BU_LABEL, description: `Only ${BU_LABEL}s in your own region are listed.`, oneOf: units.map((u) => ({ const: u.id, title: u.name })) },
      'cost_owning_unit_id',
      unitIds.has(defaults.cost_owning_unit_id ?? ''),
    ),
    budget_usd: withDefault(
      { type: 'string', title: 'Budget a month (USD)', description: 'A positive amount a month, such as 5000 or 5000.50.', minLength: 1, maxLength: 15 },
      'budget_usd',
    ),
    budget_from: withDefault({ type: 'string', title: 'Budget starts', format: 'date' }, 'budget_from'),
    budget_to: withDefault({ type: 'string', title: 'Budget ends', format: 'date' }, 'budget_to'),
    justification: withDefault({ type: 'string', title: 'Reason', description: 'Why this budget is needed.', minLength: 1, maxLength: 2000 }, 'justification'),
    suggested_code: withDefault({ type: 'string', title: 'Suggested code (optional)', maxLength: 120 }, 'suggested_code'),
  }
  return { type: 'object' as const, properties, required: [...REQUEST_FIELDS] as string[] }
}

export const RequestFormAnswer = z.object({
  display_name: z.string().max(1000),
  type: z.string().max(64),
  cost_owning_unit_id: z.string().max(64),
  budget_usd: z.string().max(64),
  budget_from: z.string().max(64),
  budget_to: z.string().max(64),
  justification: z.string().max(4000),
  suggested_code: z.string().max(200).optional(),
})

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export type RequestBodyResult =
  | { ok: true; body: z.infer<typeof ProjectRequestBody> }
  | { ok: false; problems: string[] }

export function toRequestBody(f: RequestFields, regionId: string, idempotencyKey?: string): RequestBodyResult {
  const problems: string[] = []
  for (const k of ['budget_from', 'budget_to'] as const) {
    const v = (f[k] ?? '').trim()
    if (v !== '' && !(DAY_RE.test(v) && isRealUtcDay(v))) problems.push(`${k} must be a real date written YYYY-MM-DD`)
  }
  if (problems.length > 0) return { ok: false, problems }
  const code = (f.suggested_code ?? '').trim()
  const candidate = {
    display_name: (f.display_name ?? '').trim(),
    type: (f.type ?? '').trim(),
    region_id: regionId,
    cost_owning_unit_id: (f.cost_owning_unit_id ?? '').trim(),
    budget: {
      amount_usd: (f.budget_usd ?? '').trim(),
      from: `${(f.budget_from ?? '').trim()}T00:00:00Z`,
      to: `${(f.budget_to ?? '').trim()}T00:00:00Z`,
    },
    justification: (f.justification ?? '').trim(),
    ...(code !== '' ? { suggested_code: code } : {}),
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
  }
  const parsed = ProjectRequestBody.safeParse(candidate)
  if (parsed.success) return { ok: true, body: parsed.data }
  return {
    ok: false,
    problems: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'request'}: ${i.message}`),
  }
}
