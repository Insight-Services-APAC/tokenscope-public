import type { PreviewFeature } from '../preview-features'
import type { HelpEntry } from './using-tokenscope'

const COUNT_EVERYONE: HelpEntry[] = [
  {
    id: 'assignment',
    term: 'Assignment',
    body: [
      "Someone with authority over your Business Unit, or an Admin, can put your usage on a project's budget for a period. Unless they run that project themselves, whoever runs it accepts the assignment first.",
      'While it is in force, usage you have not placed yourself counts towards that project. Your own tags, your own "Not on a project" and your default project come first. An assignment gives you no access to the project.',
      'My usage shows each assignment that covers you. You can leave one there. Your usage then comes off it, except usage on a budget that has ended and days too old to change.',
    ],
  },
  {
    id: 'default-project',
    term: 'Default project',
    body: [
      'A project you choose on My usage for the usage you do not tag yourself. It applies from the day you save it, never to earlier days. You can set one for all tools or for one tool.',
    ],
  },
  {
    id: 'counts-towards',
    term: 'Counts towards',
    body: [
      'Where a session or a provider-recorded day counts, and why: you tagged it, your default project placed it, an assignment placed it, or you said it is not on a project. A row can be split across projects by percentage.',
      'A row that nothing places reads as not broken down yet. It counts under your Business Unit until you tag it.',
    ],
  },
  {
    id: 'not-on-a-project',
    term: 'Not on a project',
    body: [
      'Your own answer for a session or a day that belongs to no project. It overrides your default project and any assignment, and the row leaves your needs tagging list.',
    ],
  },
  {
    id: 'ended-project-rows',
    term: "Can't be changed",
    body: [
      "A session or a day that counts, in whole or in part, towards a project that has ended. Usage on an ended project never moves, so the row cannot be tagged again and is not in your needs tagging list.",
    ],
  },
]

const M365_COPILOT: HelpEntry[] = [
  {
    id: 'm365-copilot-credits',
    term: 'Microsoft 365 Copilot credits',
    body: [
      'Microsoft counts Copilot use in credits, per person and per UTC day, and reports a day a day or two later. A day still settling is drawn hatched; a day Microsoft has not reported shows as missing, never as zero.',
      'Dollars are credits at the price per credit your organisation set, marked estimated. A month with no price shows credits only, and any total that includes it says its dollars are incomplete.',
    ],
  },
  {
    id: 'm365-copilot-sessions',
    term: 'Microsoft 365 Copilot sessions',
    body: [
      'Your bigger Copilot sessions appear on My usage to tag to a project, like a Claude session. The rest of each day is one row to tag. A session shows "time not reported" when Microsoft gives no start and end time.',
      'If Microsoft reports sessions that add up to more than the day, the day stays one row and no sessions show for it.',
    ],
  },
  {
    id: 'm365-copilot-limit',
    term: 'Microsoft 365 Copilot limit',
    body: [
      'Your organisation can set a monthly credit limit per person. Microsoft stops Copilot for you when you reach it, until it resets on the first of the month (UTC). TokenScope only shows it.',
      "My usage reads what you have left from Microsoft when you open it. Elsewhere TokenScope counts from its own daily figures and says so, for example the inbox item when you have used 80% of your limit.",
    ],
  },
]

export const HELP_PREVIEW_TERMS: Record<PreviewFeature, HelpEntry[]> = {
  'm365-copilot': M365_COPILOT,
  'ai-budget': COUNT_EVERYONE,
}

export function previewHelpTerms(features: readonly string[]): HelpEntry[] {
  return (Object.keys(HELP_PREVIEW_TERMS) as PreviewFeature[]).filter((f) => features.includes(f)).flatMap((f) => HELP_PREVIEW_TERMS[f])
}
