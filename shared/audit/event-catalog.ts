import { auditEventLabel } from './event-label'
import { FEEDBACK_STATE_LABELS, type FeedbackState } from '../schemas/feedback'

export type AuditArea =
  'People' | 'Projects' | 'Usage and spend' | 'Settings' | 'Providers' | 'Access' | 'Operations'

export const AUDIT_AREAS: readonly AuditArea[] = [
  'People',
  'Projects',
  'Usage and spend',
  'Settings',
  'Providers',
  'Access',
  'Operations',
]

export interface AuditSentenceContext {
  actor: string | null
  subject: string | null
  payload: Record<string, unknown>
}

interface CatalogEntry {
  area: AuditArea
  automatic?: true
  text: (c: AuditSentenceContext) => string
}

function str(p: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = p[k]
    if (typeof v === 'string' && v.trim() !== '') return v
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  }
  return null
}

const feedbackState = (c: AuditSentenceContext): string => {
  const to = str(c.payload, 'to')
  return to && to in FEEDBACK_STATE_LABELS ? FEEDBACK_STATE_LABELS[to as FeedbackState] : 'another state'
}

const who = (c: AuditSentenceContext): string =>
  c.subject ?? str(c.payload, 'targetEmail', 'email', 'teammate_email') ?? 'a person'

const systemName = (c: AuditSentenceContext): string => {
  const n = str(c.payload, 'client_name', 'name')
  return n ? `"${n}"` : '(unnamed)'
}

const secretName = (c: AuditSentenceContext): string => {
  const n = str(c.payload, 'name')
  return n ? `the secret ${n}` : 'a secret'
}
const jobName = (c: AuditSentenceContext, ...keys: string[]): string => {
  const n = str(c.payload, ...keys)
  return n ? `the background job ${n}` : 'a background job'
}

const possessive = (name: string): string => (name.endsWith('s') ? `${name}'` : `${name}'s`)

const fromTo = (a: string | null, b: string | null): string =>
  a && b ? ` from ${a} to ${b}` : b ? ` to ${b}` : ''

const campaign = (c: AuditSentenceContext): string => {
  const n = str(c.payload, 'name') ?? c.subject
  return n ? `the FinOps campaign "${n}"` : 'a FinOps campaign'
}

const changedFields = (p: Record<string, unknown>): string | null => {
  const v = p.changed
  if (!Array.isArray(v)) return null
  const names = v.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
  return names.length > 0 ? names.join(', ') : null
}

const annotation = (c: AuditSentenceContext): string => {
  const t = str(c.payload, 'title')
  return t ? `the note "${t}"` : 'a note'
}

const annotatedCampaign = (c: AuditSentenceContext): string => {
  const n = str(c.payload, 'campaignName')
  return n ? `the FinOps campaign "${n}"` : 'the FinOps campaign charts'
}

const on = (verb: string, fallback: string) => (c: AuditSentenceContext) =>
  `${verb} ${c.subject ?? fallback}`

const CATALOG: Record<string, CatalogEntry> = {
  'teammate-role-changed': {
    area: 'People',
    text: (c) =>
      `changed ${possessive(who(c))} role${fromTo(str(c.payload, 'previousRole'), str(c.payload, 'newRole'))}`,
  },
  'teammate-org-unit-changed': {
    area: 'People',
    text: (c) => `moved ${who(c)} to a different Business Unit`,
  },
  'personal-fields-removed': {
    area: 'People',
    automatic: true,
    text: (c) => {
      const n = c.payload.removed
      return typeof n === 'number'
        ? `removed the personal fields of ${n} long-gone ${n === 1 ? 'person' : 'people'}`
        : 'removed the personal fields of long-gone people'
    },
  },
  'teammate-personal-fields-restored': {
    area: 'People',
    text: (c) => `restored the name and email of ${who(c)}, who had come back after their personal fields were removed`,
  },
  'teammate-placement-provenance-changed': {
    area: 'People',
    text: (c) => `changed how ${who(c)} was placed in a Business Unit`,
  },
  'teammate-region-reassigned': {
    area: 'People',
    text: (c) => `moved ${who(c)} to another region`,
  },
  'teammate-sessions-revoked': {
    area: 'People',
    text: (c) => `signed ${who(c)} out of every device`,
  },
  'teammate-provisioned': { area: 'People', text: (c) => `added ${who(c)} as a teammate` },
  'teammate-directory-adopted': {
    area: 'People',
    text: (c) => `linked ${who(c)} to their directory record`,
  },
  'teammate-identity-merged': {
    area: 'People',
    text: (c) => `merged two sign-in identities for ${who(c)}`,
  },
  'teammate-jit-created': {
    area: 'People',
    automatic: true,
    text: (c) => `${who(c)} signed in for the first time and an account was created`,
  },
  'teammate-jit-excluded': {
    area: 'People',
    automatic: true,
    text: (c) => `${who(c)} signed in but is on the exclusion list, so no account was created`,
  },
  'teammate-jit-no-upn': {
    area: 'People',
    automatic: true,
    text: () => 'A sign-in arrived without an email address, so no account was created',
  },
  'teammate-bill-adopted': {
    area: 'People',
    automatic: true,
    text: (c) => `Spend already billed to ${who(c)} was attached to their new account`,
  },
  'teammate-bind-collision': {
    area: 'People',
    automatic: true,
    text: (c) => `Two accounts claimed the same sign-in for ${who(c)}, so it was not linked`,
  },
  'teammate-excluded-flagged': {
    area: 'People',
    automatic: true,
    text: (c) => `${who(c)} was flagged for clean-up because they are on the exclusion list`,
  },
  'teammate-excluded-cleaned': {
    area: 'People',
    automatic: true,
    text: (c) => `${who(c)}'s data was cleaned up because they are on the exclusion list`,
  },
  'privileged-identity-cleanup-report': {
    area: 'People',
    automatic: true,
    text: () => 'The clean-up of excluded accounts finished and reported what it found',
  },
  'privileged-identity-cleanup-aborted': {
    area: 'People',
    automatic: true,
    text: () => 'The clean-up of excluded accounts stopped without changing anything',
  },
  'directory-exclusion-added': {
    area: 'People',
    text: (c) => `added ${who(c)} to the exclusion list`,
  },
  'directory-exclusion-removed': {
    area: 'People',
    text: (c) => `removed ${who(c)} from the exclusion list`,
  },
  'identity-linked': {
    area: 'People',
    text: () => 'linked another sign-in identity to their account',
  },
  'identity-unlinked': {
    area: 'People',
    text: () => 'unlinked a sign-in identity from their account',
  },
  'identity-sync-github': {
    area: 'People',
    automatic: true,
    text: () => 'GitHub logins were matched to people in the directory',
  },
  'copilot-login-mapped': { area: 'People', text: (c) => `matched a GitHub login to ${who(c)}` },
  'org-unit-created': {
    area: 'People',
    text: (c) =>
      `created the Business Unit ${str(c.payload, 'name', 'display_name', 'code') ?? ''}`.trim(),
  },
  'org-unit-updated': { area: 'People', text: on('changed the Business Unit', 'a Business Unit') },
  'org-unit-moved': {
    area: 'People',
    text: (c) =>
      `moved the Business Unit ${c.subject ?? str(c.payload, 'code') ?? 'a Business Unit'} under a different parent`,
  },
  'org-unit-retired': { area: 'People', text: on('retired the Business Unit', 'a Business Unit') },
  'cou-owner-assigned': {
    area: 'People',
    text: (c) => `made ${who(c)} an owner of a Business Unit`,
  },
  'cou-owner-revoked': {
    area: 'People',
    text: (c) => `removed ${who(c)} as an owner of a Business Unit`,
  },
  'region-created': {
    area: 'People',
    text: (c) => `created the region ${c.subject ?? str(c.payload, 'code', 'name') ?? ''}`.trim(),
  },
  'region-updated': { area: 'People', text: on('changed the region', 'a region') },
  'region-deleted': {
    area: 'People',
    text: (c) => `deleted the region ${c.subject ?? str(c.payload, 'code', 'name') ?? ''}`.trim(),
  },
  'region-leader-assigned': {
    area: 'People',
    text: (c) =>
      `made ${str(c.payload, 'email', 'targetEmail') ?? 'a person'} a leader of ${c.subject ?? 'a region'}`,
  },
  'region-leader-revoked': {
    area: 'People',
    text: (c) => `removed a leader from ${c.subject ?? 'a region'}`,
  },
  'region-rule-set': {
    area: 'People',
    text: () => 'set a rule that places directory people in a region',
  },
  'region-rule-removed': {
    area: 'People',
    text: () => 'removed a rule that places directory people in a region',
  },
  'region-placement-re-resolved': {
    area: 'People',
    text: (c) => `re-ran placement for ${c.subject ?? 'a region'}`,
  },
  'placement-check-started': { area: 'People', text: () => 'started a placement check' },
  'org-setup-settings-changed': {
    area: 'People',
    text: () => 'changed the placement settings',
  },
  'org-setup-decision-dismissed': {
    area: 'People',
    text: () => 'dismissed a placement decision',
  },

  'project-created': {
    area: 'Projects',
    text: (c) =>
      `created the project ${c.subject ?? str(c.payload, 'code', 'project_code') ?? ''}`.trim(),
  },
  'project-updated': { area: 'Projects', text: on('changed the project', 'a project') },
  'project-deleted': {
    area: 'Projects',
    text: (c) => `deleted the project ${c.subject ?? str(c.payload, 'code') ?? ''}`.trim(),
  },
  'project-member-added': {
    area: 'Projects',
    text: (c) => `added ${str(c.payload, 'email') ?? 'a person'} to ${c.subject ?? 'a project'}`,
  },
  'project-member-removed': {
    area: 'Projects',
    text: (c) =>
      `removed ${str(c.payload, 'email') ?? 'a person'} from ${c.subject ?? 'a project'}`,
  },
  'project-budget-end-acknowledged': { area: 'Projects', text: (c) => `said the budget on ${c.subject ?? 'a project'} is meant to end` },
  'project-repo-bound': { area: 'Projects', text: (c) => `${c.payload.named_only === true ? 'named' : 'bound'} the repository ${str(c.payload, 'repository') ?? ''} ${c.payload.named_only === true ? 'bound to' : 'to'} ${c.subject ?? 'a project'}`.replace('  ', ' ') },
  'project-repo-unbound': { area: 'Projects', text: (c) => `removed the repository ${str(c.payload, 'repository') ?? ''} from ${c.subject ?? 'a project'}`.replace('  ', ' ') },
  'project-asked-member': { area: 'Projects', text: (c) => `asked a member about their usage on ${c.subject ?? 'a project'}` },
  'project-member-role-changed': {
    area: 'Projects',
    text: (c) => `changed a member's role on ${c.subject ?? 'a project'}`,
  },
  'project-request-created': { area: 'Projects', text: () => 'asked for a new project' },
  'project-request-approved': {
    area: 'Projects',
    text: (c) =>
      `approved the project request ${str(c.payload, 'name', 'display_name') ?? ''}`.trim(),
  },
  'project-request-rejected': {
    area: 'Projects',
    text: (c) =>
      `turned down the project request ${str(c.payload, 'name', 'display_name') ?? ''}`.trim(),
  },
  'project-request-withdrawn': { area: 'Projects', text: () => 'withdrew their project request' },
  'project-manager-granted': { area: 'Projects', text: (c) => `made ${who(c)} a project manager` },
  'project-manager-revoked': {
    area: 'Projects',
    text: (c) => `removed ${who(c)} as a project manager`,
  },
  'project-lifecycle-policy-updated': {
    area: 'Projects',
    text: () => 'changed when projects end or close',
  },
  'project-lifecycle-policy-cleared': {
    area: 'Projects',
    text: () => 'cleared the region rule for when projects end',
  },
  'activity-type-created': {
    area: 'Projects',
    text: (c) => `added the activity type ${str(c.payload, 'name', 'label', 'code') ?? ''}`.trim(),
  },
  'activity-type-updated': {
    area: 'Projects',
    text: (c) =>
      `changed the activity type ${str(c.payload, 'name', 'label', 'code') ?? ''}`.trim(),
  },
  'activity-use-case-created': {
    area: 'Projects',
    text: (c) => `added the use case ${str(c.payload, 'label') ?? ''}`.trim(),
  },
  'activity-use-case-updated': {
    area: 'Projects',
    text: () => 'changed a use case',
  },
  'agent-linked': {
    area: 'Projects',
    text: (c) => `linked the agent ${str(c.payload, 'name') ?? 'an agent'} to a project`,
  },
  'agent-unlinked': {
    area: 'Projects',
    text: (c) => `took the agent ${str(c.payload, 'name') ?? 'an agent'} off its project`,
  },
  'agent-added': {
    area: 'Projects',
    text: (c) => `added the agent ${str(c.payload, 'name') ?? 'an agent'} to a project by hand`,
  },
  'agent-removed': {
    area: 'Projects',
    text: (c) => `removed the agent ${str(c.payload, 'name') ?? 'an agent'} that was added by hand`,
  },
  'tagging-guidance-updated': {
    area: 'Projects',
    text: () => 'changed the tagging guidance for a region',
  },
  'session-tagged': {
    area: 'Projects',
    text: (c) => {
      const code = str(c.payload, 'project_code')
      return c.payload['not_on_a_project']
        ? 'marked a session as not on a project'
        : `moved a session to ${code ?? 'a project'}`
    },
  },
  'sessions-reclassified': {
    area: 'Projects',
    text: (c) => {
      const ids = c.payload['session_ids']
      const n = Array.isArray(ids) ? ids.length : 0
      return `reclassified ${n} ${n === 1 ? 'session' : 'sessions'} in one approved group`
    },
  },
  'sessions-reclassify-declined': {
    area: 'Projects',
    text: (c) => {
      const ids = c.payload['session_ids']
      const n = Array.isArray(ids) ? ids.length : 0
      const why = c.payload['not_confirmed'] === true ? 'the move was not confirmed' : 'a group of moves was declined'
      return `left ${n} ${n === 1 ? 'session' : 'sessions'} where they were: ${why}`
    },
  },
  'work-stretch-set': {
    area: 'Projects',
    text: (c) => {
      const after = (c.payload['after'] ?? {}) as Record<string, unknown>
      const activity = str(after, 'activity')
      const item = str(after, 'work_item')
      return `set the kind of work${activity ? ` to ${activity}` : ''}${item ? ` on ${item}` : ''} from now on in a session`
    },
  },
  'work-item-delivered': {
    area: 'Projects',
    text: (c) => `marked ${str(c.payload, 'work_item') ?? str((c.payload['after'] ?? {}) as Record<string, unknown>, 'work_item') ?? 'a work item'} delivered`,
  },
  'copilot-default-project-set': {
    area: 'Projects',
    text: () => 'changed their default project for Copilot days with no repository',
  },
  'work-source-preference-changed': {
    area: 'Projects',
    text: () => 'changed which automatic sources may say what their work is',
  },
  'unaccounted-usage-tagged': {
    area: 'Projects',
    text: () => 'assigned a day of unassigned usage to a project',
  },
  'm365-session-tagged': {
    area: 'Projects',
    text: () => 'assigned a Microsoft 365 session to a project',
  },
  'session-tag-undone': { area: 'Projects', text: () => 'undid a change to how their own usage was labelled' },
  'session-admin-deleted': { area: 'Projects', text: () => 'deleted a device session' },
  'session-ended': { area: 'Projects', text: () => 'ended a device session' },
  'session-gc-closed': {
    area: 'Projects',
    automatic: true,
    text: () => 'Sessions that went quiet were closed',
  },
  'session-pii-purged': {
    area: 'Projects',
    automatic: true,
    text: () => 'Personal details were removed from sessions past their retention period',
  },
  'usage-assignment-created': {
    area: 'Projects',
    text: () => 'set up an assignment of usage to a project',
  },
  'usage-assignment-change-proposed': {
    area: 'Projects',
    text: () => 'proposed a change to a usage assignment',
  },
  'usage-assignment-changed': { area: 'Projects', text: () => 'changed a usage assignment' },
  'usage-assignment-declined': { area: 'Projects', text: () => 'declined a usage assignment' },
  'usage-assignment-accepted': { area: 'Projects', text: () => 'accepted a usage assignment' },
  'usage-assignment-ended': { area: 'Projects', text: () => 'ended a usage assignment' },
  'usage-assignment-deleted': { area: 'Projects', text: () => 'deleted a usage assignment' },
  'usage-assignment-confirmed': {
    area: 'Projects',
    text: () => 'confirmed a usage assignment is still right',
  },
  'usage-assignment-left': { area: 'Projects', text: () => 'left a usage assignment' },
  'usage-assignment-lapsed': {
    area: 'Projects',
    automatic: true,
    text: () => 'A usage assignment lapsed because nobody confirmed it',
  },
  'usage-assignment-previewed': { area: 'Projects', text: () => 'previewed a usage assignment' },
  'usage-default-set': { area: 'Projects', text: () => 'set a default project for usage' },
  'usage-default-cleared': { area: 'Projects', text: () => 'cleared a default project for usage' },
  'worklist-dismissed': { area: 'Projects', text: () => 'dismissed items from their to-do list' },
  'worklist-restored': { area: 'Projects', text: () => 'restored items to their to-do list' },
  'worklist-dismissal-superseded': {
    area: 'Projects',
    automatic: true,
    text: () => 'Dismissed to-do items came back because new usage arrived',
  },
  'inbox-acked': { area: 'Projects', text: () => 'cleared notifications from their inbox' },

  'allocation-created': {
    area: 'Usage and spend',
    text: (c) => `set a budget for ${c.subject ?? 'a project or Business Unit'}`,
  },
  'allocation-updated': {
    area: 'Usage and spend',
    text: (c) => `changed a budget for ${c.subject ?? 'a project or Business Unit'}`,
  },
  'allocation-topup-added': {
    area: 'Usage and spend',
    text: (c) => `added to the budget of ${c.subject ?? 'a project or Business Unit'}`,
  },
  'allocation-split-set': { area: 'Usage and spend', text: () => 'changed how a budget is split' },
  'ai-budget-year-set': { area: 'Usage and spend', text: () => 'set an AI budget for the year' },
  'ai-budget-unit-people-viewed': {
    area: 'Usage and spend',
    text: (c) => `looked at the people behind the budget of ${c.subject ?? 'a Business Unit'}`,
  },
  'budget-request-filed': { area: 'Usage and spend', text: () => 'asked for more budget' },
  'budget-request-withdrawn': {
    area: 'Usage and spend',
    text: () => 'withdrew a request for more budget',
  },
  'budget-request-approved': {
    area: 'Usage and spend',
    text: () => 'approved a request for more budget',
  },
  'budget-request-rejected': {
    area: 'Usage and spend',
    text: () => 'turned down a request for more budget',
  },
  'actual-spend-surface-adjusted': {
    area: 'Usage and spend',
    automatic: true,
    text: () => "Reported spend was adjusted to match the provider's figures",
  },
  'spend-quarantined': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'Spend was set aside because the device that sent it stopped reporting',
  },
  'over-emission-quarantine-lifted': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'Spend that was set aside was released',
  },
  'over-emission-admin-decided': {
    area: 'Usage and spend',
    text: () => 'decided what to do with spend that was set aside',
  },
  'over-emission-resolved': {
    area: 'Usage and spend',
    text: () => 'resolved a usage flag on their own spend',
  },
  'over-attribution-flagged': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'More spend was attributed than the provider billed',
  },
  'reconciliation-gap-flagged': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'Reported spend and the provider bill differ by more than the allowed amount',
  },
  'attribution-org-unclassified': {
    area: 'Usage and spend',
    automatic: true,
    text: (c) =>
      `Usage from ${c.subject ? possessive(c.subject) : 'a'} device came from an Anthropic organisation that is not registered`,
  },
  'attribution-unknown-project': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'Usage named a project that TokenScope does not know',
  },
  'attribution-spill-unauthorized': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'Usage named a project its sender is not a member of',
  },
  'attribution-spill-ended': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'Usage named a project that has already ended',
  },
  'copilot-overage-allocation-computed': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'Copilot overage was shared out between Business Units',
  },
  'copilot-rate-plan-created': {
    area: 'Usage and spend',
    text: () => 'set up a Copilot rate plan',
  },
  'reporting-snapshot-closed': {
    area: 'Usage and spend',
    text: (c) =>
      `closed the reporting snapshot${str(c.payload, 'period', 'month') ? ` for ${str(c.payload, 'period', 'month')}` : ''}`,
  },
  'rate-card-created': { area: 'Usage and spend', text: () => 'added a rate card' },
  'rate-card-retired': { area: 'Usage and spend', text: () => 'retired a rate card' },
  'rate-card-lines-added': {
    area: 'Usage and spend',
    automatic: true,
    text: (c) => {
      const models = Array.isArray(c.payload.models)
        ? c.payload.models.filter((m): m is string => typeof m === 'string')
        : []
      return models.length > 0
        ? `an upgrade added list prices for ${models.join(', ')} to a rate card`
        : 'an upgrade added list prices to a rate card'
    },
  },
  'rate-refresh-applied': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'the list price refresh wrote a new version of a rate card',
  },
  'rate-refresh-held': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'the list price refresh held a price change for an Admin to look at',
  },
  'rate-refresh-model-dropped': {
    area: 'Usage and spend',
    automatic: true,
    text: () => 'a model left the public price file and kept its last prices',
  },
  'rate-refresh-accepted': { area: 'Usage and spend', text: () => 'accepted a held list price change' },
  'rate-refresh-dismissed': { area: 'Usage and spend', text: () => 'dismissed a held list price change' },
  'm365-price-set': { area: 'Usage and spend', text: () => 'set a Microsoft 365 price' },
  'm365-price-retired': { area: 'Usage and spend', text: () => 'retired a Microsoft 365 price' },
  'personal-subscription-declared': {
    area: 'Usage and spend',
    text: () => 'declared a personal subscription',
  },
  'personal-subscription-updated': {
    area: 'Usage and spend',
    text: () => 'changed a personal subscription',
  },
  'personal-subscription-revoked': {
    area: 'Usage and spend',
    text: () => 'removed a personal subscription',
  },
  'report-export-teammate-axis': {
    area: 'Usage and spend',
    text: () => 'exported a report that lists people',
  },
  'report-teammate-viewed': {
    area: 'Usage and spend',
    text: (c) => `opened the usage detail of ${who(c)}`,
  },
  'report-teammate-export': {
    area: 'Usage and spend',
    text: (c) => `exported the usage detail of ${who(c)}`,
  },
  'finops-person-opened': {
    area: 'Usage and spend',
    text: (c) => `opened the FinOps savings detail of ${who(c)}`,
  },
  'finops-project-opened': {
    area: 'Usage and spend',
    text: () => 'opened the FinOps savings of a project, naming its members',
  },
  'finops-exported': {
    area: 'Usage and spend',
    text: (c) => (c.payload.namedPeople === false ? 'exported the FinOps savings by Business Unit' : 'exported the FinOps savings, naming people'),
  },
  'finops-practice-exported': {
    area: 'Usage and spend',
    text: () => 'exported the FinOps practice figures, naming nobody',
  },
  'microsoft-idle-seats-exported': {
    area: 'Usage and spend',
    text: () => 'exported the idle Microsoft 365 Copilot seats, naming people',
  },
  'microsoft-idle-seats-opened': {
    area: 'Usage and spend',
    text: () => 'opened the names of people with an idle Microsoft 365 Copilot seat',
  },
  'microsoft-limits-exported': {
    area: 'Usage and spend',
    text: () => 'exported the people at their Microsoft limit, naming them',
  },
  'microsoft-seats-exported': {
    area: 'Usage and spend',
    text: () => 'exported the Microsoft 365 Copilot seats by Business Unit',
  },
  'microsoft-limit-people-opened': {
    area: 'Usage and spend',
    text: () => 'opened the names of people at their Microsoft limit in a Business Unit',
  },
  'finops-campaign-created': {
    area: 'Usage and spend',
    text: (c) => `created ${campaign(c)}`,
  },
  'finops-campaign-changed': {
    area: 'Usage and spend',
    text: (c) => {
      const fields = changedFields(c.payload)
      return `changed ${campaign(c)}${fields ? ` (${fields})` : ''}`
    },
  },
  'finops-campaign-archived': {
    area: 'Usage and spend',
    text: (c) => `archived ${campaign(c)}`,
  },
  'finops-campaign-restored': {
    area: 'Usage and spend',
    text: (c) => `restored ${campaign(c)} from the archive`,
  },
  'finops-annotation-added': {
    area: 'Usage and spend',
    text: (c) => `added ${annotation(c)} to ${annotatedCampaign(c)}`,
  },
  'finops-annotation-removed': {
    area: 'Usage and spend',
    text: (c) => `removed ${annotation(c)} from ${annotatedCampaign(c)}`,
  },

  'governance-setting-changed': {
    area: 'Settings',
    text: (c) => {
      const key = str(c.payload, 'key') ?? 'a governance setting'
      const label = key.replace(/[-_.]+/g, ' ')
      const after = str(c.payload, 'after')
      const before = str(c.payload, 'before')
      const scope = c.subject ? ` for ${c.subject}` : ''
      return after != null
        ? `set ${label}${scope} to ${after}${before != null ? ` (was ${before})` : ''}`
        : `changed ${label}${scope}`
    },
  },
  'governance-setting-cleared': {
    area: 'Settings',
    text: (c) => {
      const key = str(c.payload, 'key') ?? 'a governance setting'
      const label = key.replace(/[-_.]+/g, ' ')
      const scope = c.subject ? ` for ${c.subject}` : ''
      return `removed the regional value of ${label}${scope}; it uses the company default again`
    },
  },
  'classification-rule-created': {
    area: 'Settings',
    text: (c) => {
      const after = (c.payload['after'] ?? {}) as Record<string, unknown>
      const activity = str(after, 'activity')
      return `added a classification rule${activity ? ` for ${activity}` : ''}`
    },
  },
  'classification-rule-updated': {
    area: 'Settings',
    text: (c) => {
      const after = (c.payload['after'] ?? {}) as Record<string, unknown>
      const activity = str(after, 'activity')
      return `changed a classification rule${activity ? ` for ${activity}` : ''}`
    },
  },
  'classification-rule-deleted': { area: 'Settings', text: () => 'removed a classification rule' },
  'classification-rules-reordered': { area: 'Settings', text: () => 'changed the order of the classification rules' },
  'classification-switch-changed': {
    area: 'Settings',
    text: (c) =>
      str(c.payload, 'action') === 'on-now'
        ? 'turned auto-classification on now'
        : 'kept auto-classification off',
  },
  'preview-features-updated': {
    area: 'Settings',
    text: () => 'changed which preview features are on',
  },
  'reporting-line-setting-updated': {
    area: 'Settings',
    text: (c) =>
      `set the directory field that gives each person's job function to "${str(c.payload, 'to') ?? 'another field'}"`,
  },
  'client-connection-policy-updated': {
    area: 'Settings',
    text: () => 'changed the client connection policy',
  },
  'mail-settings-updated': { area: 'Settings', text: () => 'changed the mail settings' },
  'mail-test-sent': { area: 'Settings', text: () => 'sent a test email' },
  'alert-mail-preferences-changed': {
    area: 'Settings',
    text: () => 'changed their alert email preferences',
  },
  'alert-mail-stopped': {
    area: 'Settings',
    text: () => 'stopped alert emails from a link in the email',
  },
  'm365-people-settings-changed': {
    area: 'Settings',
    text: () => 'changed the Microsoft 365 people settings',
  },
  'governance-cutover-preflight-verified': {
    area: 'Settings',
    text: () => 'checked that the governance cut-over is ready',
  },
  'governance-cutover-activated': {
    area: 'Settings',
    text: () => 'switched on the new governance rules',
  },
  'governance-cutover-rolled-back': {
    area: 'Settings',
    text: () => 'switched the governance rules back',
  },
  'governance-unresolved-recheck': {
    area: 'Settings',
    text: () => 'rechecked usage that has no governance owner',
  },
  'secret-write-started': { area: 'Settings', text: (c) => `started saving ${secretName(c)}` },
  'secret-set': { area: 'Settings', text: (c) => `saved ${secretName(c)}` },
  'secret-rotated': { area: 'Settings', text: (c) => `replaced ${secretName(c)}` },
  'secret-set-unrecorded': {
    area: 'Settings',
    text: (c) => `saved ${secretName(c)}, but its record could not be written`,
  },
  'secret-write-failed': {
    area: 'Settings',
    text: (c) => `tried to save ${secretName(c)}, and it failed`,
  },
  'secret-write-outcome-unknown': {
    area: 'Settings',
    text: (c) => `tried to save ${secretName(c)}, and the result is unknown`,
  },

  'provider-enterprise-created': { area: 'Providers', text: () => 'added a GitHub enterprise' },
  'provider-enterprise-updated': {
    area: 'Providers',
    text: (c) => `changed the GitHub enterprise ${c.subject ?? ''}`.trim(),
  },
  'provider-enterprise-deleted': { area: 'Providers', text: () => 'removed a GitHub enterprise' },
  'provider-org-created': { area: 'Providers', text: () => 'added a provider organisation' },
  'provider-org-updated': {
    area: 'Providers',
    text: (c) => `changed the provider organisation ${c.subject ?? ''}`.trim(),
  },
  'provider-org-deleted': { area: 'Providers', text: () => 'removed a provider organisation' },
  'provider-org-discovered': { area: 'Providers', text: () => 'found GitHub organisations to add' },
  'github-coverage-recheck-triggered': {
    area: 'Providers',
    text: () => 'asked TokenScope to recheck GitHub coverage',
  },
  'github-coverage-recheck-completed': {
    area: 'Providers',
    automatic: true,
    text: () => 'The GitHub coverage recheck finished',
  },
  'copilot-bill-repull-triggered': {
    area: 'Providers',
    text: () => 'asked TokenScope to read the Copilot bill again',
  },
  'copilot-bill-repull-completed': {
    area: 'Providers',
    automatic: true,
    text: () => 'Reading the Copilot bill again finished',
  },
  'copilot-bill-repull-failed': {
    area: 'Providers',
    automatic: true,
    text: () => 'Reading the Copilot bill again failed',
  },
  'reconciliation-backfill-requested': {
    area: 'Providers',
    text: () => 'asked for provider history to be read again',
  },
  'm365-tenant-connected': { area: 'Providers', text: () => 'connected a Microsoft 365 tenant' },
  'm365-tenant-disconnected': {
    area: 'Providers',
    text: () => 'disconnected the Microsoft 365 tenant',
  },
  'm365-backfill-requested': {
    area: 'Providers',
    text: () => 'asked for Microsoft 365 history to be read again',
  },
  'provider-wire-shape-probe-attempted': {
    area: 'Providers',
    text: () => 'started a check of what a provider sends back',
  },
  'openai-workspace-verified': {
    area: 'Providers',
    text: () => 'checked OpenAI usage and member access',
  },
  'provider-wire-shape-probed': {
    area: 'Providers',
    text: () => 'checked what a provider sends back',
  },

  'grant-revoked': { area: 'Access', text: () => "withdrew a grant to see someone's usage" },
  'report-access-granted': { area: 'Access', text: (c) => `gave ${who(c)} access to a report` },
  'report-access-revoked': {
    area: 'Access',
    text: (c) => `took away ${possessive(who(c))} access to a report`,
  },
  'report-scope-denied': {
    area: 'Access',
    automatic: true,
    text: () => 'A report was refused because the person asking is not allowed to see it',
  },
  'persona-impersonation': { area: 'Access', text: (c) => `started acting as ${who(c)}` },
  'system-client-created': {
    area: 'Access',
    text: (c) => `created the system identity ${systemName(c)}`,
  },
  'system-client-revoked': {
    area: 'Access',
    text: (c) => `revoked the system identity ${systemName(c)}`,
  },
  'system-client-read': {
    area: 'Access',
    automatic: true,
    text: (c) => `The system identity ${systemName(c)} read project costs`,
  },
  'system-client-denied': {
    area: 'Access',
    automatic: true,
    text: (c) => `A request from the system identity ${systemName(c)} was refused`,
  },
  'system-client-failed': {
    area: 'Access',
    automatic: true,
    text: (c) => `A request from the system identity ${systemName(c)} failed`,
  },
  'persona-impersonation-end': { area: 'Access', text: () => 'stopped acting as another person' },
  'dev-login': { area: 'Access', text: () => 'signed in with the development login' },
  'demo-signin': { area: 'Access', text: () => 'signed in to the demo' },
  logout: { area: 'Access', text: () => 'signed out' },
  oauth_authorize: { area: 'Access', text: () => 'allowed an app to sign in for them' },
  oauth_client_register: {
    area: 'Access',
    text: () => 'registered an app that can sign in to TokenScope',
  },
  oauth_token_issue: { area: 'Access', text: () => 'was given a new sign-in token for an app' },
  oauth_token_revoke: { area: 'Access', text: () => 'revoked an app sign-in token' },
  'oauth-gc-swept': {
    area: 'Access',
    automatic: true,
    text: () => 'Expired app sign-in tokens were cleared',
  },
  'instance-enrolled-provisional': { area: 'Access', text: () => 'started setting up a device' },
  'instance-confirmed': { area: 'Access', text: () => 'confirmed a device' },
  'usage-imported': {
    area: 'Usage and spend',
    text: (c) => {
      const rows = str(c.payload, 'rows_new')
      return `imported earlier usage of a device${rows ? ` (${rows} rows)` : ''}`
    },
  },
  'instance-renamed': { area: 'Access', text: () => 'renamed a device' },
  'instance-revoked': { area: 'Access', text: () => 'stopped a device from sending usage' },
  'emit-handoff-minted': { area: 'Access', text: () => 'started connecting a device' },
  'emit-provisioned': { area: 'Access', text: () => 'finished connecting a device' },

  'admin-run-worker': {
    area: 'Operations',
    text: (c) => `ran ${jobName(c, 'worker', 'workerName', 'name')} now`,
  },
  'worker-enabled': { area: 'Operations', text: (c) => `turned on ${jobName(c, 'worker')}` },
  'worker-disabled': { area: 'Operations', text: (c) => `turned off ${jobName(c, 'worker')}` },
  'telemetry-recovery-requested': {
    area: 'Operations',
    text: () => 'asked for lost device usage to be recovered',
  },
  'human-override': {
    area: 'Settings',
    text: (c) =>
      `chose ${str(c.payload, 'choice') ?? 'to go ahead'} after seeing this warning: "${str(c.payload, 'warning') ?? 'a warning'}"`,
  },
  'financial-year-setting-updated': {
    area: 'Settings',
    text: () => 'changed the month the financial year starts in',
  },
  'feedback-settings-updated': { area: 'Settings', text: () => 'changed the feedback settings' },
  'feedback-sent': { area: 'Operations', text: () => 'sent feedback' },
  'feedback-written-back': { area: 'Operations', text: () => 'wrote back on their feedback' },
  'feedback-answered': { area: 'Operations', text: () => 'answered a piece of feedback' },
  'feedback-state-set': {
    area: 'Operations',
    text: (c) => `set a piece of feedback to ${feedbackState(c)}`,
  },
  'feedback-picture-shown': { area: 'Operations', text: () => 'opened the picture of a piece of feedback' },
  'feedback-issue-set': {
    area: 'Operations',
    text: (c) => `${c.payload.set === false ? 'removed' : 'set'} the GitHub issue of a piece of feedback`,
  },
  'feedback-github-on': { area: 'Settings', text: () => 'turned on making a GitHub issue for every piece of feedback, after the connection check passed' },
  'feedback-issue-made': { area: 'Operations', automatic: true, text: () => 'A GitHub issue was made for a piece of feedback' },
  'feedback-github-answer': {
    area: 'Operations',
    automatic: true,
    text: (c) => `${str(c.payload, 'login') ?? 'Somebody'} answered a piece of feedback in GitHub`,
  },
  'feedback-github-state': {
    area: 'Operations',
    automatic: true,
    text: (c) => `${str(c.payload, 'login') ?? 'Somebody'} set a piece of feedback to ${feedbackState(c)} in GitHub`,
  },
  'feedback-deleted': { area: 'Operations', text: () => 'deleted their feedback' },
  'feedback-purged': {
    area: 'Operations',
    automatic: true,
    text: () => 'Old feedback and feedback pictures were deleted',
  },
  'topup-warning-setting-updated': {
    area: 'Settings',
    text: () => 'changed the amount above which a top-up shows a warning',
  },
  'unit-asked-project-manager': { area: 'Operations', text: () => 'asked a project manager about their project budget' },
  'unit-tagging-reminder-sent': { area: 'Operations', text: () => 'reminded a unit’s people to put their work on a project' },
  'alert-sent-to-person': { area: 'Operations', text: (c) => `sent an alert to ${who(c)}` },
  'ops-alert-delivered': {
    area: 'Operations',
    automatic: true,
    text: () => 'A service alert was sent',
  },
  'ops-alert-failed': {
    area: 'Operations',
    automatic: true,
    text: () => 'A service alert could not be sent',
  },
  'ops-alert-reminded': {
    area: 'Operations',
    automatic: true,
    text: () => 'A reminder about an open service alert was sent',
  },
  'ops-alert-recovered': {
    area: 'Operations',
    automatic: true,
    text: () => 'A service problem cleared',
  },
  'ops-alert-suppressed': {
    area: 'Operations',
    automatic: true,
    text: () => 'A service alert was held back',
  },
}

export const AUDIT_EVENT_CATALOG: Readonly<Record<string, CatalogEntry>> = CATALOG

export const AUTOMATIC_EVENT_TYPES: readonly string[] = Object.entries(CATALOG)
  .filter(([, e]) => e.automatic)
  .map(([type]) => type)

export function auditEventArea(type: string): AuditArea | null {
  return CATALOG[type]?.area ?? null
}

export function auditEventTypesInArea(area: AuditArea): string[] {
  return Object.entries(CATALOG)
    .filter(([, e]) => e.area === area)
    .map(([type]) => type)
}

export function auditCauseLabel(actorSystem: string | null | undefined): string {
  if (!actorSystem) return 'TokenScope'
  const name = actorSystem.replace(/^worker:/, '').replace(/-worker$/, '')
  if (name === actorSystem) return `TokenScope (${auditEventLabel(name).toLowerCase()})`
  return `The ${auditEventLabel(name).toLowerCase()} job`
}

export interface AuditLine {
  line: string
  area: AuditArea | null
  automatic: boolean
  generic: boolean
}

export function describeAuditEvent(input: {
  eventType: string
  automatic: boolean
  actorName: string | null
  actorSystem: string | null
  subjectName: string | null
  payload: unknown
}): AuditLine {
  const entry = CATALOG[input.eventType]
  const payload =
    input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
      ? (input.payload as Record<string, unknown>)
      : {}
  if (!entry) {
    const label = auditEventLabel(input.eventType)
    return {
      line: input.automatic
        ? label
        : `${input.actorName ?? auditCauseLabel(input.actorSystem)}: ${label}`,
      area: null,
      automatic: input.automatic,
      generic: true,
    }
  }
  const text = entry.text({
    actor: input.automatic ? null : input.actorName,
    subject: input.subjectName,
    payload,
  })
  if (entry.automatic) {
    return {
      line: text.charAt(0).toUpperCase() + text.slice(1),
      area: entry.area,
      automatic: true,
      generic: false,
    }
  }
  const who2 = input.automatic
    ? auditCauseLabel(input.actorSystem)
    : (input.actorName ?? auditCauseLabel(input.actorSystem))
  return { line: `${who2} ${text}`, area: entry.area, automatic: input.automatic, generic: false }
}

// why(security): a payload is shown to admins and sent to the browser, so a value under a key that names a secret never leaves the server.
const SECRET_KEY =
  /(secret|token|password|passwd|credential|api[_-]?key|authorization|private[_-]?key|bearer)/i
const MAX_DEPTH = 6

export function redactAuditPayload(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[too deep]'
  if (Array.isArray(value)) return value.map((v) => redactAuditPayload(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] =
        SECRET_KEY.test(k) && typeof v !== 'boolean' && v != null ? '[hidden]' : redactAuditPayload(v, depth + 1)
    }
    return out
  }
  return value
}

export interface AuditField {
  label: string
  value: string
}
export interface AuditChange {
  label: string
  before: string
  after: string
}

function humanKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function show(v: unknown): string {
  if (v == null) return 'none'
  if (typeof v === 'string') return v
  if (typeof v === 'boolean') return v ? 'yes' : 'no'
  if (typeof v === 'number') return String(v)
  return JSON.stringify(v)
}

function flatten(v: unknown, prefix: string, out: Map<string, unknown>, depth = 0): void {
  if (v && typeof v === 'object' && !Array.isArray(v) && depth < 4) {
    const entries = Object.entries(v as Record<string, unknown>)
    if (entries.length === 0 && prefix) out.set(prefix, '')
    for (const [k, x] of entries) flatten(x, prefix ? `${prefix}.${k}` : k, out, depth + 1)
    return
  }
  out.set(prefix, v)
}

export function auditPayloadFields(payload: unknown): {
  changes: AuditChange[]
  details: AuditField[]
} {
  const flat = new Map<string, unknown>()
  flatten(payload, '', flat)
  flat.delete('')
  const used = new Set<string>()
  const changes: AuditChange[] = []

  const pair = (beforeKey: string, afterKey: string, label: string) => {
    if (!flat.has(beforeKey) || !flat.has(afterKey)) return
    changes.push({ label, before: show(flat.get(beforeKey)), after: show(flat.get(afterKey)) })
    used.add(beforeKey)
    used.add(afterKey)
  }
  for (const [b, a] of [
    ['before', 'after'],
    ['from', 'to'],
  ] as const) {
    pair(b, a, 'Value')
    for (const k of flat.keys()) {
      if (k.startsWith(`${b}.`)) {
        const rest = k.slice(b.length + 1)
        pair(k, `${a}.${rest}`, humanKey(rest))
      }
    }
  }
  for (const k of [...flat.keys()]) {
    const m = /^previous([A-Z].*)$/.exec(k) ?? /^prev_(.*)$/.exec(k)
    if (!m) continue
    const rest = m[1]!
    const lower = rest.charAt(0).toLowerCase() + rest.slice(1)
    for (const cand of [`new${rest}`, `new_${rest}`, `next${rest}`, lower]) {
      if (cand !== k && flat.has(cand) && !used.has(cand)) {
        pair(k, cand, humanKey(rest))
        break
      }
    }
  }
  const details: AuditField[] = []
  for (const [k, v] of flat) {
    if (used.has(k)) continue
    details.push({ label: humanKey(k.replace(/\./g, ' ')), value: show(v) })
  }
  return { changes, details }
}
