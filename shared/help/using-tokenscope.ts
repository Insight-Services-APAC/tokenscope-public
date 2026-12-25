export interface HelpEntry {
  id: string
  term: string
  body: string[]
}

export const HELP_TERMS: HelpEntry[] = [
  {
    id: 'session',
    term: 'Session',
    body: [
      'One working session in your AI coding tool. If you resume it later, it carries on as the same session. A session is what you tag to a project. Helpers the tool starts along the way count as part of it.',
    ],
  },
  {
    id: 'device',
    term: 'Device',
    body: [
      'One tool on a computer, connected to TokenScope. Containers that use the same tool and share one home folder usually count as one device. You name and revoke your devices on My account.',
      'A device reads Sending when TokenScope has recorded usage from it in the last 24 hours, Idle when none has been recorded for up to 30 days, and Not in use after that. A device connected in the last 30 days with no usage yet reads Idle. Cannot send means TokenScope is rejecting the credential the device sends with, and it is the only state that is a fault.',
    ],
  },
  {
    id: 'provider-recorded-day',
    term: 'Provider-recorded day',
    body: [
      'Usage your provider counted for a day beyond what was recorded from your devices. It has a date and an amount but no times, because the provider reports it by the day. You can tag it to a project the same way as a session.',
    ],
  },
  {
    id: 'unallocated',
    term: 'Unallocated',
    body: ['Usage that is not on a project. It counts under your Business Unit until you tag it to a project.'],
  },
  {
    id: 'allowance',
    term: 'Allowance',
    body: [
      'An amount of unallocated usage per person each month that TokenScope treats as normal. It is the same for everyone. Going past it shows on your own pages and to the owner of your Business Unit. It stops nothing.',
    ],
  },
  {
    id: 'budget',
    term: 'Budget',
    body: ['An amount set for a project. Budgets are for reporting: TokenScope enforces no limit and blocks nothing.'],
  },
  {
    id: 'business-unit',
    term: 'Business Unit',
    body: ['The part of the organisation that usage is reported under. Each person is placed under one, and a Business Unit can have owners who can see its figures.'],
  },
  {
    id: 'usage',
    term: 'Usage',
    body: [
      'The answer to "what did I, my project or my Business Unit use, and on what?" Usage comes from your devices and from the provider\'s own figures. Budgets read Usage figures.',
    ],
  },
  {
    id: 'chargeback',
    term: 'Chargeback',
    body: ['The answer to "what does each Business Unit pay?" Chargeback figures come only from the provider\'s usage and billing data.'],
  },
  {
    id: 'estimated',
    term: 'Estimated',
    body: [
      'A figure that may still change. Chargeback figures read Estimated, then Settling, then Provisional, on each provider\'s own timetable. Usage marked indicative was worked out from the devices\' own reports and may differ from what the provider records.',
    ],
  },
  {
    id: 'dismissed',
    term: 'Dismissed',
    body: [
      'An item you have decided to leave unallocated, so it stops asking for a decision. The usage stays in your unallocated total. You can restore it from the Dismissed list. If its cost later grows by more than $1, it comes back to your list of usage to tag.',
    ],
  },
  {
    id: 'not-the-providers-number',
    term: "Why is my number not the provider's?",
    body: [
      "TokenScope shows two different things and keeps them apart. Usage is what your tools did, worked out from what your devices report and from the provider's per-day figures. Chargeback is what the provider bills, and it is what each Business Unit pays. Usage does not have to add up to a bill, and a bill does not have to add up to your usage.",
      "For example, your devices report $40 for a day and the provider's own figure for you that day is $52. Your Usage shows $52, with the extra $12 listed as a provider-recorded day for you to tag. The provider's invoice can still read another amount, because it covers every person and tool on the account and is issued on the provider's own timetable.",
    ],
  },
  {
    id: 'estimated-figures',
    term: 'Estimated figures',
    body: [
      "Some figures are worked out by TokenScope and not read from the provider. Your devices report how many tokens were used, and TokenScope prices them from the provider's published rates. Usage from Copilot, usage sent again later to fill a gap, and usage from a Claude organisation TokenScope does not check against the provider's figures are marked indicative for this reason.",
      "For example, a session of one million input tokens at a list rate of $3 per million reads $3.00. If your contract rate or a discount is different, the provider's figure for the same session will be different too.",
    ],
  },
  {
    id: 'not-settled-yet',
    term: 'Figures not settled yet',
    body: [
      "A figure keeps changing for a while after its day ends. Devices send late, and each provider finishes its own figures on its own timetable: about 30 days after the day for Anthropic, and some time after the month ends for GitHub Copilot. A day that is still filling is drawn partial and left out of trends and averages, so it never looks like a dip.",
      "For example, on the 3rd of the month, last month's chargeback still reads Estimated. The same month read after the provider has settled can be higher or lower, and that later figure is the one to compare with the bill.",
    ],
  },
  {
    id: 'utc-days',
    term: 'Days are UTC',
    body: [
      'Every day in TokenScope runs from 00:00 to 24:00 UTC, because the providers report and bill in UTC days. A month and a budget period follow the same days. The time of a single event, such as when a session ran, shows in your own time; only the days are UTC.',
      'For example, work you finish at 9am on 1 December in Sydney (UTC+11) happened at 22:00 on 30 November UTC, so it counts on 30 November and in the November total.',
    ],
  },
]

export const HELP_WHAT_HAPPENS: HelpEntry[] = [
  {
    id: 'over-a-budget',
    term: 'I go over a budget',
    body: [
      'Nothing stops you or your tools. The project reads Over on My projects. Its managers and the owners of its Business Unit see it counted on My projects and on their Business Unit, as it nears and passes its budget; nobody gets an inbox item for it.',
    ],
  },
  {
    id: 'i-dismiss-an-item',
    term: 'I dismiss an item',
    body: ['It leaves your list of usage to tag and moves to the Dismissed list. Its usage stays unallocated, and you can restore it.'],
  },
  {
    id: 'i-open-a-day',
    term: 'I open a day on My usage',
    body: [
      'Pick a day on the Daily spend chart, with the mouse or the arrow keys and Enter, to see that day session by session: one lane for each session across the 24 UTC hours, coloured by project, with the busiest stretch boxed and a table of the same sessions. Only you can see it. Nothing in a report or on a manager\'s page shows your day this way.',
      'For example, if Tuesday cost $750, the lanes can show that four sessions ran at once between 14:10 and 15:40. A session that ran across midnight shows only its part of that UTC day, and its cost is the cost on that day.',
    ],
  },
  {
    id: 'my-project-ends',
    term: 'My project ends',
    body: [
      'You can no longer tag usage to it. On My projects it folds under Ended projects, unless it has usage in the month shown, when it stays listed above the fold. Under Last month, a project that ended during that month keeps its card.',
    ],
  },
  {
    id: 'i-stop-using-a-device',
    term: 'I stop using a device',
    body: [
      'After a day with no recorded usage it reads Idle, and after 30 days it moves under Not in use on My account. Neither is a warning. It may still be able to send, so revoke the devices you no longer have. Revoking takes away its credential for sending, and connecting a device again is quick.',
    ],
  },
  {
    id: 'i-use-a-personal-subscription',
    term: 'I use a personal subscription',
    body: [
      'Declare it on My account for the Claude tool, or Codex on a ChatGPT plan, that you pay for yourself. The usage stays visible in your Usage figures and is not flagged for having no company bill behind it. Declaring does not by itself change Chargeback.',
    ],
  },
]
