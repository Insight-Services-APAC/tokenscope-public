import { dateTimeFormat } from '#shared/format/date-time-format'
import { coverageOrgGapSubject } from '#shared/inbox/coverage-states'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'

export interface InboxItem {
  id: string
  category: string
  severity: 'info' | 'attention' | 'urgent'
  subject: string
  body: Record<string, unknown>
  related_entity_kind: string | null
  related_entity_id: string | null
  target_allocation_id: string | null
  target_project_code: string | null
  target_device_name?: string | null
  ack_state: 'unread' | 'read' | 'acknowledged' | 'dismissed' | 'resolved'
  ack_at: string | null
  created_at: string
}

export type DrawerBodyVariant =
  | 'over-budget'
  | 'nearly-used'
  | 'velocity'
  | 'sync-conflict'
  | 'personal-subscription'
  | 'over-emission'
  | 'project-request'
  | 'budget-request'
  | 'sections'
  | 'unknown'

export function variantForCategory(category: string): DrawerBodyVariant {
  switch (category) {
    case 'over-budget':
      return 'over-budget'
    case 'budget-nearly-used':
      return 'nearly-used'
    case 'velocity-warning':
      return 'velocity'
    case 'sync-conflict':
    case 'structural-conflict':
      return 'sync-conflict'
    case 'personal-subscription-prompt':
      return 'personal-subscription'
    case 'over-emission-escalated':
      return 'over-emission'
    case 'project-request':
    case 'project-request-decided':
      return 'project-request'
    case 'quota-request':
    case 'quota-request-decided':
      return 'budget-request'
    case 'sent-to-you':
    case 'feedback-new':
    case 'feedback-github':
    case 'feedback-answered':
    case 'base-allowance':
    case 'added-to-project':
    case 'assignment-waiting':
    case 'assignment-decided':
    case 'assignment-confirm':
    case 'assignment-ending':
    case 'project-ending-soon':
    case 'budget-ending':
    case 'project-ended-retag':
    case 'untagged-backlog':
    case 'reconciliation-gap':
    case 'went-silent':
    case 'over-attribution':
    case 'connector-health':
    case 'read-path-stale':
    case 'joiner-selection-cap':
    case 'attribution-gap':
    case 'ops-alert':
    case 'github-coverage-gap':
    case 'copilot-bill-unsettled':
    case 'copilot-bill-unclassified':
    case 'm365-prepaid-runout':
    case 'm365-overage':
    case 'm365-report-changed':
    case 'm365-near-limit':
    case 'ai-budget-tool-forecast':
    case 'ai-budget-company-forecast':
    case 'ai-budget-unit-over':
    case 'ai-budget-unit-over-owner':
    case 'ai-budget-unused-seats':
      return 'sections'
    default:
      return 'unknown'
  }
}

export function itemSubject(item: Pick<InboxItem, 'category' | 'subject' | 'body'>): string {
  if (item.category === 'github-coverage-gap' && item.body?.kind === 'org-gap') {
    const { org, enterpriseExternalId, state } = item.body
    if (typeof org === 'string' && typeof enterpriseExternalId === 'string' && typeof state === 'string') {
      return coverageOrgGapSubject(org, enterpriseExternalId, state)
    }
  }
  return item.subject
}

export { inboxCategoryLabel as categoryLabel, inboxCategoryBadge as categoryBadge } from '#shared/inbox/categories'

export function closedNote(item: Pick<InboxItem, 'ack_state' | 'body'>): string | null {
  if (item.ack_state !== 'resolved') return null
  const b = item.body ?? {}
  if (b.closed_reason === 'period-ended') {
    if (typeof b.closed_week_start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.closed_week_start)) {
      return `Closed automatically: the week of ${fmtUtcDay(b.closed_week_start, { year: true })} is over.`
    }
    if (typeof b.closed_month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(b.closed_month)) {
      const month = dateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
        .format(Date.parse(`${b.closed_month}-01T00:00:00Z`))
      return `Closed automatically: ${month} is over.`
    }
    return 'Closed automatically: the period it was about is over.'
  }
  if (b.closed_reason === 'budget-raised') {
    const cap = typeof b.closed_cap_usd === 'number' ? b.closed_cap_usd : Number(b.closed_cap_usd)
    return Number.isFinite(cap)
      ? `Closed automatically: the budget was raised to ${fmtUsd(cap, { whole: true })} and the project is inside it.`
      : 'Closed automatically: the budget was raised and the project is inside it.'
  }
  return null
}
