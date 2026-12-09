import { ALERT_KINDS, NOTICE_STAYS, type AlertAudience } from '../alerts/kinds'
import { ALERT_MENU_PAGES } from '../alerts/menus'
import type { HelpEntry } from './using-tokenscope'

const AUDIENCE_WORDS: Record<AlertAudience, string> = {
  self: 'you',
  'project-people': "the project's managers, and the people who tagged usage to it this month or last",
  'project-managers': "the project's current managers, and nobody else",
  'project-managers-owners':
    "the project's managers and the owners of its Business Unit; a project with neither counts for its region's admins, and the administrators of the whole deployment",
  'project-managers-else-region-admins':
    "the project's managers; a project with none counts for its region's admins, and the administrators of the whole deployment",
  'region-admins': "the region's admins, and the administrators of the whole deployment",
  'platform-admins': 'the administrators of the whole deployment',
  'finance-readers': 'the people who may read the AI budget for the whole company, and the administrators of the whole deployment',
  'unit-owner': 'the owner of the Business Unit',
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

const pageOf = (m: keyof typeof ALERT_MENU_PAGES) => ALERT_MENU_PAGES[m]

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1) + (s.endsWith('.') ? '' : '.')

export const HELP_ALERT_COUNTS: HelpEntry[] = ALERT_KINDS.filter((k) => k.output === 'page')
  .filter((k) => !('preview' in k))
  .map((k) => {
  const owner = 'ownerMenu' in k && k.ownerMenu ? k.ownerMenu : null
  const admin = 'adminMenu' in k && k.adminMenu ? k.adminMenu : null
  const lists =
    owner || admin
      ? [
          `"${pageOf(k.menu).title}" for managers`,
          ...(owner ? [`"${pageOf(owner).title}" for owners`] : []),
          ...(admin ? [`"${pageOf(admin).title}" for admins`] : []),
        ].join(', ')
      : `"${pageOf(k.menu).title}"`
  return {
    id: `alert-${slug(k.kind)}`,
    term: k.label,
    body: [
      `A count on the menu for ${AUDIENCE_WORDS[k.audience]}. Nobody gets an inbox item for it.`,
      `Where it is listed: ${lists}.`,
      sentence(`It stops counting when ${k.dealtWith}`),
    ],
  }
})

export const HELP_ALERT_INBOX: HelpEntry[] = ALERT_KINDS.filter((k) => k.output === 'inbox' && !('preview' in k)).map((k) => ({
  id: `alert-${slug(k.kind)}`,
  term: k.label,
  body: [
    k.type === 'notice'
      ? `One item in your inbox, listing each one. It leaves your inbox ${NOTICE_STAYS.afterRead} after you read it, or ${NOTICE_STAYS.unread} after it arrived if you never do.`
      : sentence(`One item in your inbox, listing each one. A line leaves when ${k.dealtWith}`),
  ],
}))

export const HELP_ALERTS_INTRO: string[] = [
  'Work shows as a count on the menu entry of the page where it is done, and as a list on that page. The count falls as things are dealt with.',
  'Your inbox holds only things about you: one item per kind, listing each thing, updated in place.',
  'Email is off unless you choose it under My account, Email, and only when your TokenScope can send mail. You can choose a summary, daily or weekly, and to be emailed at once for a few kinds, at most five a day. Every email has a link that stops it.',
]
