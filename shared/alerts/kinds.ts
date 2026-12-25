import type { AlertMenu } from './menus'
import type { PreviewFeature } from '../preview-features'

export const ALERT_AUDIENCES = [
  'self',
  'project-people',
  'project-managers',
  'project-managers-owners',
  'project-managers-else-region-admins',
  'region-admins',
  'platform-admins',
  'finance-readers',
  'unit-owner',
] as const
export type AlertAudience = (typeof ALERT_AUDIENCES)[number]

export { ALERT_MENUS } from './menus'
export type { AlertMenu } from './menus'

interface KindBase {
  kind: string
  label: string
  dealtWith: string
  audience: AlertAudience
  severity: 'info' | 'attention' | 'urgent'
  emailAtOnce: boolean
  preview?: PreviewFeature
}

export interface PageKind extends KindBase {
  type: 'condition'
  output: 'page'
  menu: AlertMenu
  ownerMenu?: AlertMenu
  countBy?: 'subject' | 'person'
  adminMenu?: AlertMenu
}

export interface InboxKind extends KindBase {
  type: 'condition' | 'notice'
  output: 'inbox'
  period: 'week' | 'month' | null
  titleMany: string
}

export type AlertKind = PageKind | InboxKind

const page = <const K extends Omit<PageKind, 'type' | 'output'>>(k: K) =>
  ({ ...k, type: 'condition', output: 'page' }) as const satisfies PageKind
const aboutYou = <const K extends Omit<InboxKind, 'output'>>(k: K) => ({ ...k, output: 'inbox' }) as const satisfies InboxKind

const budgetAlert = <const K extends Pick<InboxKind, 'kind' | 'label' | 'dealtWith' | 'audience' | 'severity' | 'titleMany'>>(k: K) =>
  ({ ...k, type: 'condition', output: 'inbox', period: 'month', emailAtOnce: false, preview: 'ai-budget' }) as const satisfies InboxKind

export const ALERT_KINDS = [
  page({
    kind: 'over-budget',
    label: 'Over budget',
    dealtWith: 'spend is back within the budget (the budget was raised, or the spend corrected), the project ends, or the month ends',
    audience: 'project-managers-owners',
    severity: 'attention',
    emailAtOnce: true,
    menu: 'my-projects',
    ownerMenu: 'business-units',
    adminMenu: 'admin-projects',
  }),
  page({
    kind: 'budget-nearly-used',
    label: 'Budget nearly used',
    dealtWith:
      'the project goes over (then it counts as over budget), spend falls below 80% of the budget, the project ends, or the month ends',
    audience: 'project-managers-owners',
    severity: 'info',
    emailAtOnce: false,
    menu: 'my-projects',
    ownerMenu: 'business-units',
    adminMenu: 'admin-projects',
  }),
  page({
    kind: 'quota-request',
    label: 'Budget request waiting',
    dealtWith: 'the request is approved, rejected or withdrawn',
    audience: 'project-managers-else-region-admins',
    severity: 'attention',
    emailAtOnce: true,
    menu: 'my-projects',
    adminMenu: 'admin-project-requests',
  }),
  page({
    kind: 'project-request',
    label: 'Project request waiting',
    dealtWith: 'the request is approved, rejected or withdrawn',
    audience: 'region-admins',
    severity: 'attention',
    emailAtOnce: true,
    menu: 'admin-project-requests',
  }),
  page({
    kind: 'assignment-waiting',
    label: 'Assignment waiting for you',
    dealtWith: 'you accept or decline it, the assigner deletes it, or it lapses after 30 days',
    audience: 'project-managers-else-region-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'my-projects',
    adminMenu: 'admin-project-requests',
    preview: 'ai-budget',
  }),
  page({
    kind: 'over-emission-escalated',
    label: 'Escalated usage flag',
    dealtWith: 'an admin resolves the flag',
    audience: 'region-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-usage-flags',
    countBy: 'person',
  }),
  page({
    kind: 'sync-conflict',
    label: 'Sync conflict',
    dealtWith: 'the conflict is resolved',
    audience: 'region-admins',
    severity: 'info',
    emailAtOnce: false,
    menu: 'admin-reconciliation',
  }),
  page({
    kind: 'connector-health',
    label: 'Owed bills not placed',
    dealtWith: 'no owed bill is past its grace period',
    audience: 'platform-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-reconciliation',
  }),
  page({
    kind: 'copilot-bill-unsettled',
    label: 'Copilot bill not settled',
    dealtWith: 'that month for that organisation or enterprise is settled',
    audience: 'region-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-providers',
  }),
  page({
    kind: 'copilot-bill-unclassified',
    label: 'Copilot spend unclassified',
    dealtWith: 'that month for that organisation or enterprise is classified',
    audience: 'region-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-providers',
  }),
  page({
    kind: 'github-coverage-gap',
    label: 'GitHub coverage lost',
    dealtWith: 'the organisation is connected again, or the enterprise regains its census',
    audience: 'platform-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-providers',
  }),
  page({
    kind: 'm365-prepaid-runout',
    label: 'Prepaid Copilot credits running out',
    dealtWith: "TokenScope's projection puts the run-out more than 14 days away",
    audience: 'platform-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-providers',
    preview: 'm365-copilot',
  }),
  page({
    kind: 'm365-overage',
    label: 'Copilot credits in paid overage',
    dealtWith: 'the month ends',
    audience: 'platform-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-providers',
    preview: 'm365-copilot',
  }),
  page({
    kind: 'm365-report-changed',
    label: "Microsoft's Copilot report changed shape",
    dealtWith: 'the next read of that report passes its check',
    audience: 'platform-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-diagnostics',
    preview: 'm365-copilot',
  }),
  page({
    kind: 'read-path-stale',
    label: 'Usage reading stalled',
    dealtWith: 'the reader is healthy again',
    audience: 'platform-admins',
    severity: 'urgent',
    emailAtOnce: true,
    menu: 'admin-diagnostics',
  }),
  page({
    kind: 'joiner-selection-cap',
    label: 'Too many devices to read',
    dealtWith: "a run's selection fits its cap",
    audience: 'platform-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-diagnostics',
  }),
  page({
    kind: 'attribution-gap',
    label: 'Device behind',
    dealtWith: 'the device catches up, goes quiet or is closed',
    audience: 'platform-admins',
    severity: 'urgent',
    emailAtOnce: true,
    menu: 'admin-diagnostics',
  }),
  page({
    kind: 'ops-alert',
    label: 'Service alert',
    dealtWith: 'the operations check sees the condition healthy',
    audience: 'platform-admins',
    severity: 'urgent',
    emailAtOnce: true,
    menu: 'admin-diagnostics',
  }),
  page({
    kind: 'feedback-new',
    label: 'New feedback',
    dealtWith: 'an admin gives the feedback another state, or it is deleted',
    audience: 'platform-admins',
    severity: 'info',
    emailAtOnce: true,
    menu: 'admin-feedback',
  }),
  page({
    kind: 'feedback-github',
    label: "Feedback can't reach GitHub",
    dealtWith: 'feedback reaches GitHub again, or an admin turns off making issues by itself',
    audience: 'platform-admins',
    severity: 'attention',
    emailAtOnce: false,
    menu: 'admin-feedback',
  }),
  aboutYou({
    kind: 'velocity-warning',
    type: 'condition',
    label: 'Your usage is rising',
    dealtWith: 'the week ends',
    audience: 'self',
    severity: 'attention',
    emailAtOnce: false,
    period: 'week',
    titleMany: 'Your usage is rising ({n} weeks)',
  }),
  aboutYou({
    kind: 'reconciliation-gap',
    type: 'condition',
    label: 'Your usage is below what the provider reports',
    dealtWith: "the gap closes or the month's figures settle",
    audience: 'self',
    severity: 'attention',
    emailAtOnce: false,
    period: 'month',
    titleMany: 'Your usage is below what the provider reports for {n} months',
  }),
  aboutYou({
    kind: 'over-attribution',
    type: 'condition',
    label: 'Your usage is above what the provider reports',
    dealtWith: "the gap closes or the month's figures settle",
    audience: 'self',
    severity: 'attention',
    emailAtOnce: false,
    period: 'month',
    titleMany: 'Your usage is above what the provider reports for {n} months',
  }),
  aboutYou({
    kind: 'm365-near-limit',
    type: 'condition',
    label: 'Near your Microsoft 365 Copilot limit',
    dealtWith: 'the month resets, or your limit rises',
    audience: 'self',
    severity: 'attention',
    emailAtOnce: false,
    period: 'month',
    titleMany: 'Near your Microsoft 365 Copilot limit ({n} months)',
    preview: 'm365-copilot',
  }),
  aboutYou({
    kind: 'base-allowance',
    type: 'condition',
    label: 'Over your base allowance',
    dealtWith: 'the usage that still needs a project is at the allowance or below, nothing you can do would change it, or the month ends. Usage you gave an activity or said is not for a project needs none, and neither does a tool that a default project or an assignment covers',
    audience: 'self',
    severity: 'attention',
    emailAtOnce: false,
    period: 'month',
    titleMany: 'Over your base allowance ({n} months)',
  }),
  aboutYou({
    kind: 'went-silent',
    type: 'condition',
    label: 'A device of yours cannot send usage',
    dealtWith: 'the device signs in again',
    audience: 'self',
    severity: 'attention',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your devices cannot send usage',
  }),
  aboutYou({
    kind: 'project-ending-soon',
    type: 'condition',
    label: 'A project of yours is ending',
    dealtWith: 'the project ends, or its end date moves out of the warning window',
    audience: 'project-people',
    severity: 'attention',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your projects are ending',
  }),
  aboutYou({
    kind: 'budget-ending',
    type: 'condition',
    label: "A project's budget ends and nothing follows",
    dealtWith: 'a later budget is added, the end date moves, a manager says it is meant to end, or the project ends',
    audience: 'project-managers',
    severity: 'attention',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your projects have a budget that ends with nothing after it',
  }),
  aboutYou({
    kind: 'personal-subscription-prompt',
    type: 'condition',
    label: 'Is this a personal subscription?',
    dealtWith: 'you answer the question',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: 'month',
    titleMany: '{n} questions about personal subscriptions',
  }),
  aboutYou({
    kind: 'project-ended-retag',
    type: 'notice',
    label: 'Your project has ended',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'attention',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your projects have ended',
  }),
  aboutYou({
    kind: 'added-to-project',
    type: 'notice',
    label: 'You were added to a project',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: 'You were added to {n} projects',
  }),
  aboutYou({
    kind: 'project-request-decided',
    type: 'notice',
    label: 'Your project request was decided',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your project requests were decided',
  }),
  aboutYou({
    kind: 'quota-request-decided',
    type: 'notice',
    label: 'Your budget request was decided',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your budget requests were decided',
  }),
  aboutYou({
    kind: 'feedback-answered',
    type: 'notice',
    label: 'Your feedback was answered',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} answers to your feedback',
  }),
  aboutYou({
    kind: 'sent-to-you',
    type: 'notice',
    label: 'Something was sent to you',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} things were sent to you',
  }),
  aboutYou({
    kind: 'assignment-decided',
    type: 'notice',
    label: 'Your assignment was decided',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your assignments were decided',
    preview: 'ai-budget',
  }),
  aboutYou({
    kind: 'assignment-confirm',
    type: 'condition',
    label: 'Confirm an open assignment',
    dealtWith: 'you confirm it, give it an end date, or end it',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} open assignments to confirm',
    preview: 'ai-budget',
  }),
  aboutYou({
    kind: 'assignment-ending',
    type: 'notice',
    label: 'Your assignment is ending',
    dealtWith: 'it leaves your inbox a week after you read it, or after 30 days if you never do',
    audience: 'self',
    severity: 'info',
    emailAtOnce: false,
    period: null,
    titleMany: '{n} of your assignments are ending',
    preview: 'ai-budget',
  }),
  budgetAlert({
    kind: 'ai-budget-tool-forecast',
    label: "A tool is forecast over its year's budget",
    dealtWith: "the forecast is back within that tool's budget, the month ends, or the AI budget switch goes off",
    audience: 'finance-readers',
    severity: 'attention',
    titleMany: '{n} tools are forecast over their budget for the year',
  }),
  budgetAlert({
    kind: 'ai-budget-company-forecast',
    label: "The company is forecast over its year's AI budget",
    dealtWith: "the forecast is back within the company budget, the month ends, or the AI budget switch goes off",
    audience: 'finance-readers',
    severity: 'attention',
    titleMany: '{n} company forecasts are over the AI budget',
  }),
  budgetAlert({
    kind: 'ai-budget-unit-over',
    label: 'A Business Unit is over its month budget',
    dealtWith: "the Business Unit's spend is back within its month budget (the budget was raised or the spend corrected), the month ends, or the AI budget switch goes off",
    audience: 'finance-readers',
    severity: 'attention',
    titleMany: '{n} Business Units are over their month budget',
  }),
  budgetAlert({
    kind: 'ai-budget-unit-over-owner',
    label: 'Your Business Unit is over its month budget',
    dealtWith: "your Business Unit's spend is back within its month budget (the budget was raised or the spend corrected), the month ends, or the AI budget switch goes off",
    audience: 'unit-owner',
    severity: 'attention',
    titleMany: '{n} of your Business Units are over their month budget',
  }),
  budgetAlert({
    kind: 'ai-budget-unused-seats',
    label: 'Seats are paid for and not in use',
    dealtWith: 'no paid seat is idle, the month ends, or the AI budget switch goes off',
    audience: 'finance-readers',
    severity: 'info',
    titleMany: '{n} months with paid seats that nobody uses',
  }),
] as const satisfies readonly AlertKind[]

export type AlertKindName = (typeof ALERT_KINDS)[number]['kind']
export type ConditionKindName = Extract<(typeof ALERT_KINDS)[number], { type: 'condition' }>['kind']
export type NoticeKindName = Extract<(typeof ALERT_KINDS)[number], { type: 'notice' }>['kind']

export const NOTICE_STAYS = { afterRead: '7 days', unread: '30 days' } as const

export function kindsForSwitches<K extends AlertKind>(kinds: readonly K[], on: Readonly<Record<PreviewFeature, boolean>>): K[] {
  return kinds.filter((k) => !k.preview || on[k.preview])
}

const BY_NAME: ReadonlyMap<string, AlertKind> = new Map(ALERT_KINDS.map((k) => [k.kind, k]))

export function alertKind(name: string): AlertKind {
  const k = BY_NAME.get(name)
  if (!k) throw new Error(`alert kind "${name}" is not declared in server/alerts/kinds.ts`)
  return k
}

export const RETIRED_CATEGORIES = [
  'untagged-backlog',
  'structural-conflict',
] as const
