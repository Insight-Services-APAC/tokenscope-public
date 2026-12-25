import { dateTimeFormat } from '#shared/format/date-time-format'
import { fmtInstant, fmtUsd } from '../../composables/useFormat'
import { formatMonthWords } from '#shared/format/month-words'
import { coverageStateWords } from '#shared/inbox/coverage-states'
import { aiBudgetHref } from '#shared/alerts/budget-links'
import type { KnownInboxCategory } from '#shared/inbox/categories'
import { ALLOWANCE_STEP_COPY, allowanceItemSteps, allowanceStepSentences, knownAllowanceSteps } from '#shared/usage/allowance-ask-copy'
import type { InboxItem } from './types'

export const MISSING = 'not recorded on this alert'

export interface DrawerStep {
  text: string
  code?: string
  after?: string
}
export interface DrawerSection {
  heading: 'What happened' | 'What it means' | 'What to do'
  text?: string
  steps?: DrawerStep[]
}
export interface DrawerCopy {
  sections: DrawerSection[]
  footnote?: string
  detail?: string
  link?: DrawerAction
}
export interface DrawerAction {
  label: string
  to: string
}

export const NO_FIX_SCREEN: Partial<Record<KnownInboxCategory, string>> = {
  'sync-conflict':
    'A sync conflict is settled at the connector, not in TokenScope: no screen changes sync_conflict.resolution, and resolving the item does not either (server/workers/connector-health.ts re-raises it while it is pending).',
  'structural-conflict': 'Retired: nothing ever wrote it (server/alerts/kinds.ts RETIRED_CATEGORIES); old items share the sync-conflict body.',
  'connector-health':
    'No admin page lists owed bills waiting to be placed: the governance-unresolved diagnostics route exists (server/api/v1/admin/diagnostics/governance-unresolved.get.ts) but no screen reads it.',
}
export const PRIMARY_DESTINATION: Record<KnownInboxCategory, 'footer' | 'in-body' | 'none'> = {
  'over-budget': 'footer',
  'budget-nearly-used': 'footer',
  'velocity-warning': 'footer',
  'base-allowance': 'footer',
  'added-to-project': 'in-body',
  'ai-budget-tool-forecast': 'footer',
  'ai-budget-company-forecast': 'footer',
  'ai-budget-unit-over': 'footer',
  'ai-budget-unit-over-owner': 'footer',
  'ai-budget-unused-seats': 'footer',
  'project-request': 'in-body',
  'project-request-decided': 'in-body',
  'quota-request': 'in-body',
  'quota-request-decided': 'in-body',
  'project-ending-soon': 'footer',
  'budget-ending': 'footer',
  'project-ended-retag': 'footer',
  'untagged-backlog': 'footer',
  'sync-conflict': 'none',
  'structural-conflict': 'none',
  'over-attribution': 'footer',
  'reconciliation-gap': 'footer',
  'connector-health': 'none',
  'read-path-stale': 'footer',
  'joiner-selection-cap': 'footer',
  'attribution-gap': 'footer',
  'went-silent': 'footer',
  'github-coverage-gap': 'footer',
  'ops-alert': 'footer',
  'copilot-bill-unsettled': 'footer',
  'copilot-bill-unclassified': 'footer',
  'm365-prepaid-runout': 'footer',
  'm365-overage': 'footer',
  'm365-report-changed': 'footer',
  'm365-near-limit': 'footer',
  'personal-subscription-prompt': 'in-body',
  'over-emission-escalated': 'in-body',
  'sent-to-you': 'in-body',
  'feedback-new': 'in-body',
  'feedback-github': 'in-body',
  'feedback-answered': 'in-body',
  'assignment-waiting': 'in-body',
  'assignment-decided': 'in-body',
  'assignment-confirm': 'in-body',
  'assignment-ending': 'in-body',
}

/* why(rbac): only the admin-routed kinds may open an admin page; every other kind's button reaches a developer. */
export const ADMIN_ROUTED_KINDS: ReadonlySet<string> = new Set<KnownInboxCategory>([
  'sync-conflict',
  'structural-conflict',
  'connector-health',
  'read-path-stale',
  'joiner-selection-cap',
  'attribution-gap',
  'github-coverage-gap',
  'ops-alert',
  'copilot-bill-unsettled',
  'copilot-bill-unclassified',
  'm365-prepaid-runout',
  'm365-overage',
  'm365-report-changed',
  'project-request',
  'over-emission-escalated',
  'feedback-new',
  'feedback-github',
])

const DEVICES = '/account#your-devices'
const SORT_PROJECT = '/?sort=project'
const MY_USAGE = '/usage'
const DIAGNOSTICS = '/admin/diagnostics'
const PROVIDERS = '/admin/reconciliation?tab=providers'

export function appPath(raw: string | null): string | null {
  // why(security): an app path has one leading slash and no whitespace or control character; a browser strips those and would read "//host" as another site.
  if (!raw || !/^\/(?![/\\])[^\s\\]*$/.test(raw)) return null
  for (const ch of raw) {
    const c = ch.charCodeAt(0)
    if (c < 0x20 || c === 0x7f) return null
  }
  return raw
}

function str(body: Record<string, unknown>, k: string): string | null {
  const v = body[k]
  return typeof v === 'string' && v.trim() !== '' ? v : null
}
function num(body: Record<string, unknown>, k: string): number | null {
  const v = body[k]
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}
const usd = (v: number | null) => (v === null ? MISSING : fmtUsd(v))
const pct = (v: number | null) => (v === null ? MISSING : `${Math.round(v * 100)}%`)

function utcDay(raw: string | null): string {
  const m = raw ? /^(\d{4}-\d{2}-\d{2})/.exec(raw) : null
  if (!m) return MISSING
  const d = new Date(`${m[1]}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return MISSING
  return formatMonthWords('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }, d)
}
function utcMonth(raw: string | null): string {
  const m = raw ? /^(\d{4})-(\d{2})/.exec(raw) : null
  if (!m) return MISSING
  return dateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)),
  )
}
function instant(raw: string | null, timeZone: string): string {
  if (!raw) return MISSING
  const s = fmtInstant(raw, timeZone)
  return s === '—' ? MISSING : s
}
function shortDevice(id: string | null): string {
  return id ? id.slice(0, 8) : MISSING
}

const STATUS_STEPS: DrawerStep[] = [
  { text: "1. On that computer, check TokenScope's status. In Claude Code run", code: '/tokenscope:status', after: "; in GitHub Copilot CLI ask for the TokenScope status skill." },
  { text: '2. If it says the device is not connected, set it up again. In Claude Code run', code: '/tokenscope:setup', after: '; in GitHub Copilot CLI use the tokenscope-setup skill. Then restart the tool.' },
]
const STILL_COUNTED =
  "Where the provider reports your usage to TokenScope, it is still counted from that report, as whole days with no sessions. You cannot see which session or project it came from until the device sends again."

export function drawerCopy(
  item: Pick<InboxItem, 'category' | 'body'> & Pick<Partial<InboxItem>, 'target_device_name'>,
  timeZone: string,
): DrawerCopy | null {
  const b = item.body ?? {}
  const deviceName = item.target_device_name?.trim() || null
  switch (item.category) {
    case 'project-ending-soon': {
      const days = num(b, 'daysRemaining')
      return {
        sections: [
          {
            heading: 'What happened',
            text: `Project ${str(b, 'project') ?? MISSING} ends on ${utcDay(str(b, 'endDate'))} (UTC)${days !== null ? `, ${days} day${days === 1 ? '' : 's'} from when this alert was sent` : ''}.`,
          },
          {
            heading: 'What it means',
            text: 'Usage recorded from then on, after any grace period your admins set, is not charged to this project. TokenScope will ask you to re-tag it.',
          },
          {
            heading: 'What to do',
            text: "If the work goes on, ask the project's manager whether it is being extended, or tag new sessions to the project that takes over.",
          },
        ],
      }
    }
    case 'budget-ending': {
      const last = str(b, 'lastBudgetDay')
      const end = str(b, 'projectLastDay')
      return {
        sections: [
          {
            heading: 'What happened',
            text: `The last budget on ${str(b, 'projectName') ?? str(b, 'project') ?? MISSING} runs to ${utcDay(last)} (UTC) and no later budget is set${end ? `, while the project itself runs to ${utcDay(end)}` : ''}.`,
          },
          {
            heading: 'What it means',
            text: 'After that day the project shows "no budget set" and its budget alerts stop. Budgets report, they block nothing.',
          },
          {
            heading: 'What to do',
            text: 'Open the project to renew the budget, set a different one, or say it is meant to end. Adding a budget or moving the end date closes this alert.',
          },
        ],
      }
    }
    case 'base-allowance': {
      const open = num(b, 'openUsd')
      const total = num(b, 'unallocatedUsd')
      const cap = num(b, 'allowanceUsd')
      const steps = allowanceItemSteps(knownAllowanceSteps(b.steps))
      const answered = open !== null && total !== null && total > open
        ? ` You used ${b.atLeast === true ? 'at least ' : ''}${usd(total)} on no project in all; the rest needs nothing from you.`
        : ''
      return {
        sections: [
          {
            heading: 'What happened',
            // why(invariant): an item from before the open part existed knows only the total, so it does not say how much needs a project.
            text: `${open === null ? `You used ${usd(total)} on no project in ${utcMonth(str(b, 'month'))}` : `${b.atLeast === true ? 'At least ' : ''}${usd(open)} of your usage in ${utcMonth(str(b, 'month'))} still needs a project`}. Your base allowance is ${usd(cap)}.${answered}`,
          },
          {
            heading: 'What it means',
            text: 'The base allowance is what you can use outside a project, on all your AI tools together. It is soft: it alerts and never blocks, and your work carries on. This item leaves when what still needs a project is at the allowance or below, nothing you can do would change it, or the month (UTC) ends. Usage you gave an activity or said is not for a project, and tools a default project or an assignment covers, need no project. An activity set automatically does not count.',
          },
          {
            heading: 'What to do',
            steps: allowanceStepSentences(steps).map((text) => ({ text })),
          },
        ],
        link: allowanceLinks(b)[1],
      }
    }
    case 'added-to-project': {
      const to = appPath(str(b, 'href'))
      const project = str(b, 'projectName') ?? str(b, 'project') ?? MISSING
      const by = str(b, 'addedByName')
      return {
        sections: [
          { heading: 'What happened', text: `${by ?? 'Someone'} added you to the project ${project}.` },
          {
            heading: 'What it means',
            text: 'You can now tag your sessions to it. Usage you tag to the project counts on its budget, and the project page shows what the project has used.',
          },
          {
            heading: 'What to do',
            text: "Open the project. To have a repo count towards it, tag the repo to the project: the steps are under Tag a repo's project on your account page.",
          },
        ],
        ...(to ? { link: { label: 'Open the project', to } } : {}),
      }
    }
    case 'project-ended-retag':
      return {
        sections: [
          { heading: 'What happened', text: `Project ${str(b, 'project') ?? MISSING} has ended, and some of your usage was recorded against it after it ended.` },
          { heading: 'What it means', text: 'That usage is not charged to any project until you tag it.' },
          { heading: 'What to do', text: 'Tag those sessions to the project they belong to, in Sort my work.' },
        ],
      }
    case 'untagged-backlog':
      return {
        sections: [
          {
            heading: 'What happened',
            text: `Anthropic reports ${usd(num(b, 'anthropic_actual_usd'))} of Claude usage for you this month. Sessions from your devices account for ${usd(num(b, 'otel_attributed_usd'))} of it, so ${pct(num(b, 'gap_pct'))} is spend the provider reported that no session from your devices accounts for.`,
          },
          { heading: 'What it means', text: `Usually one of your devices is not sending usage; it can also be usage TokenScope does not record per session. ${STILL_COUNTED}` },
          { heading: 'What to do', steps: STATUS_STEPS },
        ],
      }
    case 'reconciliation-gap':
      return {
        sections: [
          {
            heading: 'What happened',
            text: `${usd(num(b, 'gap_usd'))} (${pct(num(b, 'gap_pct'))}) of the Claude usage Anthropic reports for you in ${utcMonth(str(b, 'month'))} is spend that no session from your devices accounts for. Anthropic reports ${usd(num(b, 'anthropic_actual_usd'))}; sessions from your devices account for ${usd(num(b, 'otel_attributed_usd'))}.`,
          },
          { heading: 'What it means', text: `Usually one of your devices is not sending usage; it can also be usage TokenScope does not record per session. ${STILL_COUNTED}` },
          { heading: 'What to do', steps: STATUS_STEPS },
        ],
      }
    case 'feedback-answered': {
      const to = appPath(str(b, 'href'))
      return {
        sections: [
          { heading: 'What happened', text: str(b, 'answer') ?? str(b, 'line') ?? 'Your feedback has an answer.' },
          {
            heading: 'What it means',
            text: str(b, 'wrote') ? `You wrote: “${str(b, 'wrote')}”` : 'It is about feedback you sent.',
          },
        ],
        ...(to ? { link: { label: 'Open my feedback', to } } : {}),
      }
    }
    case 'feedback-new':
      return {
        sections: [
          { heading: 'What happened', text: str(b, 'line') ?? 'New feedback is waiting.' },
          { heading: 'What to do', text: 'Read it, then answer it or give it another state.' },
        ],
        link: { label: 'Open Feedback', to: appPath(str(b, 'href')) ?? '/admin/feedback' },
      }
    case 'feedback-github':
      return {
        sections: [
          { heading: 'What happened', text: str(b, 'line') ?? "Feedback can't reach GitHub." },
          { heading: 'What to do', text: 'Press "Check the connection" in the feedback settings. Nothing is lost: what waits is sent when the connection works.' },
        ],
        link: { label: 'Open Feedback settings', to: appPath(str(b, 'href')) ?? '/admin/policies/feedback' },
      }
    case 'sent-to-you': {
      const to = appPath(str(b, 'href'))
      const note = str(b, 'note')
      return {
        sections: [
          { heading: 'What happened', text: `${str(b, 'line') ?? MISSING}${note ? `. Their note: “${note}”` : ''}` },
          {
            heading: 'What to do',
            text: to
              ? 'Open what was sent and act on it there.'
              : 'Reply to the person who sent it: the page it is about is one you cannot open.',
          },
        ],
        ...(to ? { link: { label: 'Open what was sent', to } } : {}),
      }
    }
    case 'assignment-waiting':
    case 'assignment-decided':
    case 'assignment-confirm':
    case 'assignment-ending': {
      const to = appPath(str(b, 'href'))
      const line = str(b, 'line') ?? MISSING
      const endingProject = str(b, 'endingProject')
      const words: Record<string, [string, string, string]> = {
        'assignment-waiting': [
          `An assignment of people's usage to a project you manage is waiting for you: ${line}.`,
          'Nothing counts towards the project until every project in the assignment has accepted it. If nobody answers within 30 days it lapses. A change to an assignment already accepted leaves that assignment as it is until the change is accepted.',
          'Open it to see how many people it covers and what it would add to the project, then accept or decline.',
        ],
        'assignment-decided': [
          `${line}.`,
          'An accepted assignment counts from its first day. A declined one moves nothing. A declined change leaves the assignment as it was accepted before.',
          "If it was declined and the work still belongs on that project, agree it with the project's manager and make it again.",
        ],
        'assignment-confirm': [
          `An assignment you made has no end date and has run for 90 days: ${line}.`,
          "It keeps counting these people's usage towards the project until someone ends it.",
          'Confirm that it should carry on, give it an end date, or end it.',
        ],
        'assignment-ending': endingProject
          ? [
              `A project in an assignment you made is about to end: ${line}.`,
              `After that day these people's usage no longer counts towards ${endingProject}. The assignment itself does not end, and a project in it that ends later, or has no end date, keeps its share.`,
              "A later end date on the assignment changes nothing here. If the work goes on, the project's own end date has to move, or the assignment has to name another project.",
            ]
          : [
              `An assignment you made is about to end: ${line}.`,
              "After its last day these people's usage no longer counts towards the project.",
              'If the work goes on, give the assignment a later end date.',
            ],
      }
      const [happened, means, todo] = words[item.category]!
      return {
        sections: [
          { heading: 'What happened', text: happened },
          { heading: 'What it means', text: means },
          { heading: 'What to do', text: todo },
        ],
        ...(to ? { link: { label: 'Open the assignment', to } } : {}),
      }
    }
    case 'went-silent':
      return {
        sections: [
          {
            heading: 'What happened',
            text: `Your device ${deviceName ?? shortDevice(str(b, 'instanceId'))} stopped sending usage at ${instant(str(b, 'detectedAt'), timeZone)}: TokenScope refused its sign-in.`,
          },
          { heading: 'What it means', text: STILL_COUNTED },
          { heading: 'What to do', steps: STATUS_STEPS },
        ],
        footnote: 'Nothing is blocked. This alert closes by itself when the device can send again.',
      }
    case 'over-attribution':
      return {
        sections: [
          {
            heading: 'What happened',
            text: `Your recorded sessions this month come to ${usd(num(b, 'otel_attributed_usd'))}, which is ${pct(num(b, 'over_pct'))} more than the ${usd(num(b, 'anthropic_actual_usd'))} Anthropic reports for you.`,
          },
          {
            heading: 'What it means',
            text: 'Recorded usage should not exceed what Anthropic reports, so some of it may not be yours, or may be on the wrong account.',
          },
          { heading: 'What to do', text: 'Look through My usage for sessions or devices you do not recognise. If you find one, revoke the device on your account page.' },
        ],
      }

    case 'connector-health':
      return admin(
        `${num(b, 'count') ?? MISSING} owed bill${num(b, 'count') === 1 ? ' has' : 's have'} waited more than ${num(b, 'grace_days') ?? MISSING} days to be placed.`,
        'Until a bill is placed it is not charged to a Business Unit. No screen in TokenScope lists the waiting bills yet.',
        null,
        b,
      )
    case 'read-path-stale':
      return admin(
        'TokenScope has stopped reading the usage that devices send.',
        'Usage that devices send is not recorded until the reading recovers. Diagnostics shows the reading worker and its last runs.',
        'This alert closes by itself when the reading is healthy again.',
        b,
      )
    case 'joiner-selection-cap':
      return admin(
        `More devices were due to be read than one run reads (${num(b, 'cap') ?? MISSING}).`,
        'Each run leaves out the least recently active devices, so their usage can be recorded late.',
        'This alert closes by itself when a run fits all due devices.',
        b,
      )
    case 'attribution-gap': {
      const copy = admin(
        `${str(b, 'teammate') ?? MISSING}'s device ${shortDevice(str(b, 'instance_id'))} took a new sending credential in the last day, but the newest usage recorded from it is ${roughDuration(num(b, 'gap_hours'))} older than that credential.`,
        "It may be sending usage that is not being read, which would then be missing from that person's usage and projects.",
        'This alert closes by itself when the gap is gone, which can also happen when the device stops sending.',
        b,
        { withDetail: false },
      )
      copy.sections.push({
        heading: 'What to do',
        steps: [
          { text: '1. Open Diagnostics, Attribution gaps, and press Diagnose on this device. It shows whether its usage is reaching TokenScope at all.' },
          { text: '2. If Diagnose shows usage arriving that was not recorded, re-read the device from the same panel. Re-reading needs the Admin role; a Region admin cannot.' },
          { text: '3. If Diagnose finds nothing arriving, the device is probably not sending: ask its owner to check TokenScope\'s status on that computer.' },
        ],
      })
      return copy
    }
    case 'ops-alert':
      return admin(
        `The service condition ${str(b, 'condition') ?? MISSING} is ${str(b, 'severity') ?? MISSING}.`,
        opsConditionMeaning(str(b, 'condition'), str(b, 'reason')),
        'This alert closes by itself when the condition recovers.',
        b,
      )
    case 'github-coverage-gap':
      return admin(
        str(b, 'kind') === 'capability-loss'
          ? `TokenScope can no longer tell which organisations GitHub enterprise ${str(b, 'enterpriseExternalId') ?? MISSING} covers (${str(b, 'reason') ?? MISSING}).`
          : `GitHub organisation ${str(b, 'org') ?? MISSING} in enterprise ${str(b, 'enterpriseExternalId') ?? MISSING} is ${coverageStateWords(str(b, 'state'))}.`,
        str(b, 'kind') === 'capability-loss'
          ? 'TokenScope cannot check that every organisation in this enterprise is covered, so an organisation whose Copilot usage is not read would go unnoticed. Give the reconciliation app "Enterprise organization installations: read", or check its app key, then Recheck under Admin, Reconciliation, Providers.'
          : 'Copilot usage from an organisation that is not covered is not read. Fix it in the Coverage column under Admin, Reconciliation, Providers: edit, discover, delete or recheck the organisation there.',
        'This alert closes by itself when coverage is back.',
        b,
        { withDetail: false },
      )
    case 'copilot-bill-unsettled':
      if (str(b, 'kind') === 'org-name-mismatch') {
        return admin(
          `None of the organisation names on the Copilot bill for enterprise ${str(b, 'enterprise') ?? MISSING}, ${utcMonth(str(b, 'month'))}, match an organisation registered in TokenScope.`,
          'The bill cannot be split by organisation, so all of it waits as one unallocated remainder. Check the registered organisations under Reconciliation, Providers.',
          null,
          b,
        )
      }
      return admin(
        str(b, 'kind') === 'residual-unsettled'
          ? `The part of the Copilot bill for enterprise ${str(b, 'enterprise') ?? MISSING}, ${utcMonth(str(b, 'month'))}, that no registered organisation owns has usage but no licence charge TokenScope could read.`
          : `The Copilot bill for ${str(b, 'org') ?? str(b, 'enterprise') ?? MISSING}, ${utcMonth(str(b, 'month'))}, has usage but no licence charge TokenScope could read.`,
        'That month reads as unsettled until the bill is checked. Check the organisation under Reconciliation, Providers.',
        null,
        b,
      )
    case 'copilot-bill-unclassified':
      return admin(
        str(b, 'kind') === 'conservation-violation'
          ? `The Copilot bill for ${str(b, 'org') ?? str(b, 'enterprise') ?? MISSING}, ${utcMonth(str(b, 'month'))}, does not add up: its parts differ from its total by ${usd(num(b, 'deltaUsd'))}.`
          : `The Copilot bill for ${str(b, 'org') ?? str(b, 'enterprise') ?? MISSING}, ${utcMonth(str(b, 'month'))}, has ${usd(num(b, 'unclassifiedNetUsd'))} of spend TokenScope cannot classify.`,
        'Unclassified spend is counted and flagged, and never charged. Check the organisation under Reconciliation, Providers, then run the month again.',
        null,
        b,
      )
    case 'm365-prepaid-runout':
      return admin(
        `By TokenScope's projection, prepaid Microsoft 365 Copilot credits run out in about ${num(b, 'days') ?? MISSING} days.`,
        "It is TokenScope's projection from the last settled days' use, not a Microsoft figure. Credits used after the prepaid ones go into paid overage. See Finance.",
        null,
        b,
      )
    case 'm365-overage':
      return admin(
        `Microsoft 365 Copilot credits went into paid overage in ${utcMonth(str(b, 'month'))}.`,
        'Overage credits are charged on the company line at the overage price. See Finance.',
        null,
        b,
      )
    case 'm365-report-changed':
      return admin(
        `A Microsoft 365 Copilot report TokenScope reads changed shape (${str(b, 'read') ?? MISSING}).`,
        'TokenScope stored nothing from it and keeps the last good figures until the next read of that report passes its check.',
        null,
        b,
      )
    case 'm365-near-limit': {
      const credits = (n: number | null) => (n == null ? MISSING : `${Math.round(n).toLocaleString('en-US')} credits`)
      return {
        sections: [
          {
            heading: 'What happened',
            text: `By TokenScope's count you have used ${credits(num(b, 'credits'))} of your ${credits(num(b, 'limit'))} Microsoft 365 Copilot limit in ${utcMonth(str(b, 'month'))}, as of ${str(b, 'as_of') ?? MISSING}.`,
          },
          {
            heading: 'What it means',
            text: 'Microsoft stops Copilot for you when you reach the limit, until it resets on the first of next month (UTC). TokenScope only shows it; Microsoft decides.',
          },
          { heading: 'What to do', text: 'Open My usage to see Microsoft\'s own figure for what you have left. If you need more, ask whoever manages Copilot limits in your organisation.' },
        ],
      }
    }
    case 'ai-budget-tool-forecast':
      return budgetAlert(
        b,
        'By TokenScope\'s forecast, one tool\'s spend will pass its budget for the year.',
        'It is a forecast from the days the provider has settled, not a bill. Nothing is blocked, and the tool keeps working.',
        "Open the AI budget by tool to see the forecast and what drives it, then raise the tool's budget or slow the spend.",
      )
    case 'ai-budget-company-forecast':
      return budgetAlert(
        b,
        "By TokenScope's forecast, AI spend across all tools will pass the company budget for the year.",
        'It is a forecast from the days the providers have settled, not a bill. Nothing is blocked.',
        'Open the AI budget overview to see which tools drive it, then raise the company budget or slow the spend.',
      )
    case 'ai-budget-unit-over':
      return budgetAlert(
        b,
        'A Business Unit has used more than its month budget.',
        'The figure is what the providers have billed to that Business Unit so far this month. Nothing is blocked.',
        'Open the AI budget by Business Unit to see where the spend came from, then raise its budget or talk to its owner.',
      )
    case 'ai-budget-unit-over-owner':
      return budgetAlert(
        b,
        'Your Business Unit has used more than its month budget.',
        'The figure is what the providers have billed to your Business Unit so far this month. Nothing is blocked.',
        'Open the AI budget for your Business Unit to see where the spend came from, then ask for a higher budget or slow the spend.',
      )
    case 'ai-budget-unused-seats':
      return budgetAlert(
        b,
        'Paid seats are not in use.',
        'Each idle seat is paid for whether or not anyone uses it. TokenScope counts a seat as idle when it has shown no use for the tool\'s idle window.',
        'Open the AI budget by tool to see the seats and what they cost, then ask the tool\'s admin to release the ones nobody needs.',
      )
    default:
      return null
  }
}

export function roughDuration(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours < 0) return MISSING
  if (hours < 1) return 'under an hour'
  if (hours < 36) {
    const h = Math.round(hours)
    return `about ${h} ${h === 1 ? 'hour' : 'hours'}`
  }
  const d = Math.round(hours / 24)
  return `about ${d} ${d === 1 ? 'day' : 'days'}`
}

function budgetAlert(b: Record<string, unknown>, fallback: string, means: string, todo: string): DrawerCopy {
  return {
    sections: [
      { heading: 'What happened', text: str(b, 'line') ?? fallback },
      { heading: 'What it means', text: means },
      { heading: 'What to do', text: todo },
    ],
  }
}

function admin(
  happened: string,
  means: string,
  closes: string | null,
  b: Record<string, unknown>,
  opts: { withDetail?: boolean } = {},
): DrawerCopy {
  const hint = opts.withDetail === false ? null : (str(b, 'hint') ?? str(b, 'summary'))
  return {
    sections: [
      { heading: 'What happened', text: happened },
      { heading: 'What it means', text: means },
    ],
    footnote: closes ?? undefined,
    detail: hint ?? undefined,
  }
}

// why(invariant): the item's own steps, in the order they are asked: the first that has a page is the button, the next is the link in the body.
function allowanceLinks(body: Record<string, unknown> | null | undefined): DrawerAction[] {
  return allowanceItemSteps(knownAllowanceSteps(body?.steps)).flatMap((s) => ALLOWANCE_STEP_COPY[s].link ?? [])
}

export function primaryAction(
  item: Pick<InboxItem, 'category' | 'target_allocation_id' | 'target_project_code'> & { body?: Record<string, unknown> | null },
): DrawerAction | null {
  const project = item.target_project_code ? `/projects/${encodeURIComponent(item.target_project_code)}` : null
  switch (item.category as KnownInboxCategory) {
    case 'over-budget':
    case 'budget-nearly-used':
      return item.target_allocation_id
        ? { label: 'Add top-up', to: `/allocations/${item.target_allocation_id}?focus=topup` }
        : null
    case 'project-ending-soon':
    case 'budget-ending':
      return project ? { label: 'Open project', to: project } : { label: 'Open My projects', to: '/projects' }
    case 'project-ended-retag':
      return { label: 'Sort my work', to: SORT_PROJECT }
    case 'untagged-backlog':
    case 'reconciliation-gap':
    case 'went-silent':
      return { label: 'Open my devices', to: DEVICES }
    case 'velocity-warning':
    case 'over-attribution':
    case 'm365-near-limit':
      return { label: 'Open My usage', to: MY_USAGE }
    case 'base-allowance':
      return allowanceLinks(item.body)[0] ?? null
    case 'read-path-stale':
    case 'joiner-selection-cap':
    case 'attribution-gap':
    case 'ops-alert':
    case 'm365-report-changed':
      return { label: 'Open Diagnostics', to: DIAGNOSTICS }
    case 'ai-budget-tool-forecast':
    case 'ai-budget-unused-seats':
      return { label: 'Open the AI budget', to: aiBudgetHref('by-tool') }
    case 'ai-budget-company-forecast':
      return { label: 'Open the AI budget', to: aiBudgetHref('overview') }
    case 'ai-budget-unit-over':
    case 'ai-budget-unit-over-owner':
      return { label: 'Open the AI budget', to: aiBudgetHref('by-unit') }
    case 'm365-prepaid-runout':
    case 'm365-overage':
      return { label: 'Open Finance', to: '/reporting?scope=finance' }
    case 'github-coverage-gap':
    case 'copilot-bill-unsettled':
    case 'copilot-bill-unclassified':
      return { label: 'Open Providers', to: PROVIDERS }
    default:
      return null
  }
}

export function opsConditionMeaning(condition: string | null, reason: string | null = null): string {
  switch (condition) {
    case 'telemetry-read':
      return 'TokenScope cannot read the usage devices send, so new sessions are not recorded until it can. Nothing already recorded is lost.'
    case 'attribution-stall':
      return 'Runs that should record usage against people and projects have recorded nothing for a while, although usage has reached TokenScope (or, when that cannot be measured, devices have recently signed in to send). Recent spend can be missing from their pages until this clears. When arrivals cannot be measured, this alert errs toward warning you.'
    case 'worker-fleet':
      return 'Several background jobs are failing at once, so alerts, rollups and provider reads can be late or missing.'
    case 'probe-network':
      return 'A service TokenScope depends on cannot be reached on the private network, so the jobs that use it fail until it can.'
    case 'worker-duration':
      return "Background jobs are taking close to, or longer than, the time their scheduled trigger waits for a reply. A job past it can still finish, but its run is reported as failed and may be retried, so the same work can run twice."
    case 'telemetry-cap':
      return "Device usage is close to the telemetry workspace's daily cap. Past the cap, usage sent that day is dropped and cannot be recovered."
    case 'channel-test':
      return 'This is the test message sent when TokenScope is deployed, to prove alerts reach you. Nothing is wrong.'
    default:
      if (condition?.startsWith('worker:') && reason === 'worker-partly-failing') {
        return `The background job ${condition.slice('worker:'.length)} still runs, but part of its work keeps failing, so some figures or people matches are late or missing. Admin, Workers shows which part, on the run's warnings.`
      }
      if (condition?.startsWith('worker:')) {
        return `The background job ${condition.slice('worker:'.length)} keeps failing, so the work it does (an alert, a rollup or a provider read) is late or missing.`
      }
      return 'Part of the service is not working as it should, so some figures or alerts can be late or missing.'
  }
}

// why(invariant): while a project's month total is incomplete the hourly check skips it and keeps these facts, so the drawer says from when the checks could not judge.
export const NOT_JUDGED_LINE = (since: string): string =>
  `Checks since ${since} could not judge this project: its month total is incomplete (Microsoft 365 credits with no price, or an agent's run cost not known in dollars). These figures are from the last check that could.`
