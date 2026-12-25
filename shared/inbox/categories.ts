export const INBOX_CATEGORY_GROUPS = [
  'budgets',
  'requests',
  'projects',
  'data-health',
  'copilot-billing',
  'other',
] as const
export type InboxCategoryGroup = (typeof INBOX_CATEGORY_GROUPS)[number]

export const INBOX_GROUP_LABELS: Record<InboxCategoryGroup, string> = {
  budgets: 'Budgets',
  requests: 'Requests',
  projects: 'Projects',
  'data-health': 'Data health',
  'copilot-billing': 'Copilot billing',
  other: 'Other',
}

export const INBOX_CATEGORY_INFO = {
  'over-budget': { label: 'Over budget', group: 'budgets' },
  'budget-nearly-used': { label: 'Budget nearly used', group: 'budgets' },
  'velocity-warning': { label: 'Spending fast', group: 'budgets' },
  'base-allowance': { label: 'Over your base allowance', group: 'budgets' },
  'ai-budget-tool-forecast': { label: 'Tool forecast over budget', group: 'budgets' },
  'ai-budget-company-forecast': { label: 'Company forecast over budget', group: 'budgets' },
  'ai-budget-unit-over': { label: 'Business Unit over budget', group: 'budgets' },
  'ai-budget-unit-over-owner': { label: 'Your Business Unit over budget', group: 'budgets' },
  'ai-budget-unused-seats': { label: 'Unused seats', group: 'budgets' },
  'project-request': { label: 'Project request', group: 'requests' },
  'project-request-decided': { label: 'Project decision', group: 'requests' },
  'quota-request': { label: 'Budget request', group: 'requests' },
  'quota-request-decided': { label: 'Budget decision', group: 'requests' },
  'added-to-project': { label: 'Added to a project', group: 'projects' },
  'project-ending-soon': { label: 'Project ending soon', group: 'projects' },
  'budget-ending': { label: 'Budget ends, nothing follows', group: 'budgets' },
  'project-ended-retag': { label: 'Project ended', group: 'projects' },
  'assignment-waiting': { label: 'Assignment to accept', group: 'requests' },
  'assignment-decided': { label: 'Assignment decision', group: 'requests' },
  'assignment-confirm': { label: 'Assignment to confirm', group: 'projects' },
  'assignment-ending': { label: 'Assignment ending soon', group: 'projects' },
  'untagged-backlog': { label: 'Usage not recorded', group: 'data-health' },
  'sync-conflict': { label: 'Sync conflict', group: 'data-health' },
  'structural-conflict': { label: 'Structure conflict', group: 'data-health' },
  'over-attribution': { label: 'More usage than Anthropic reports', group: 'data-health' },
  'reconciliation-gap': { label: "Usage and Anthropic's figures disagree", group: 'data-health' },
  'connector-health': { label: 'Bill not placed', group: 'data-health' },
  'read-path-stale': { label: 'Usage reading stalled', group: 'data-health' },
  'joiner-selection-cap': { label: 'Too many devices to read', group: 'data-health' },
  'attribution-gap': { label: 'Device behind', group: 'data-health' },
  'went-silent': { label: 'Device cannot send usage', group: 'data-health' },
  'github-coverage-gap': { label: 'GitHub coverage lost', group: 'data-health' },
  'ops-alert': { label: 'Service alert', group: 'data-health' },
  'copilot-bill-unsettled': { label: 'Copilot bill not settled', group: 'copilot-billing' },
  'copilot-bill-unclassified': { label: 'Copilot spend unclassified', group: 'copilot-billing' },
  'm365-prepaid-runout': { label: 'Prepaid Copilot credits running out', group: 'copilot-billing' },
  'm365-overage': { label: 'Copilot credits in paid overage', group: 'copilot-billing' },
  'm365-report-changed': { label: 'Copilot report changed shape', group: 'data-health' },
  'm365-near-limit': { label: 'Near your Microsoft 365 Copilot limit', group: 'copilot-billing' },
  'personal-subscription-prompt': { label: 'Personal subscription', group: 'other' },
  'over-emission-escalated': { label: 'Usage not confirmed by provider', group: 'other' },
  'feedback-new': { label: 'New feedback', group: 'other' },
  'feedback-github': { label: "Feedback can't reach GitHub", group: 'other' },
  'feedback-answered': { label: 'Feedback answered', group: 'other' },
  'sent-to-you': { label: 'Sent to you', group: 'other' },
} as const satisfies Record<string, { label: string; group: InboxCategoryGroup }>

export type KnownInboxCategory = keyof typeof INBOX_CATEGORY_INFO
export const KNOWN_INBOX_CATEGORIES = Object.keys(INBOX_CATEGORY_INFO) as KnownInboxCategory[]

export function categoriesInGroup(group: InboxCategoryGroup): KnownInboxCategory[] {
  return KNOWN_INBOX_CATEGORIES.filter((c) => INBOX_CATEGORY_INFO[c].group === group)
}

function info(category: string): { label: string; group: InboxCategoryGroup } | null {
  return (INBOX_CATEGORY_INFO as Record<string, { label: string; group: InboxCategoryGroup }>)[category] ?? null
}

export function inboxCategoryLabel(category: string): string {
  return info(category)?.label ?? 'Notice'
}

export function inboxCategoryGroup(category: string): InboxCategoryGroup {
  return info(category)?.group ?? 'other'
}

export function inboxCategoryBadge(category: string): string {
  return `${INBOX_GROUP_LABELS[inboxCategoryGroup(category)]} · ${inboxCategoryLabel(category)}`
}

const ENTITY_LABELS: Record<string, string> = {
  project: 'Project',
  project_request: 'Project request',
  instance: 'Device',
  teammate: 'Teammate',
  'provider-org': 'Provider organisation',
  'provider-enterprise': 'Provider enterprise',
  'over-emission': 'Usage check',
  'read-path': 'Usage reading',
  feedback: 'Feedback',
}
export function inboxEntityLabel(kind: string | null | undefined): string | null {
  return kind ? (ENTITY_LABELS[kind] ?? null) : null
}

export const INBOX_ACK_STATE_LABELS: Record<string, string> = {
  unread: 'Unread',
  read: 'Read',
  acknowledged: 'Acknowledged',
  dismissed: 'Dismissed',
  resolved: 'Resolved',
}
export function inboxAckStateLabel(state: string): string {
  return INBOX_ACK_STATE_LABELS[state] ?? 'Open'
}
