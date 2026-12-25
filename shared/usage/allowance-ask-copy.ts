import type { AllowanceAsk, AllowanceStep } from './allowance-ask'

export interface AllowanceStepCopy {
  // why(invariant): an instruction that reads on its own and after "First," alike, so it starts in lower case and carries no full stop.
  text: string
  link: { label: string; to: string } | null
}

export const ALLOWANCE_STEP_COPY: Record<AllowanceStep, AllowanceStepCopy> = {
  'copilot-default': {
    text: 'choose a default project for your Copilot usage',
    link: { label: 'Choose it on your Account page', to: '/account#copilot-default-project-card' },
  },
  'default-project': {
    text: 'choose a default project for the tools you use',
    link: { label: 'Choose it on My usage', to: '/usage#default-project' },
  },
  'ask-assignment': {
    text: 'ask your manager to assign your usage to a project',
    link: null,
  },
  'bind-repo': {
    text: 'tag the repos you work in to their projects',
    link: { label: 'Tag a repo on your Account page', to: '/account#tag-a-repo' },
  },
  'ask-to-be-added': {
    text: 'ask a project manager to add you to the project you work on',
    link: { label: 'Open My projects', to: '/projects' },
  },
  'tag-items': {
    text: 'tag what is left in Sort my work, or say it is not for a project',
    link: { label: 'Sort my work', to: '/?sort=project' },
  },
}

const TAGGING: AllowanceStep = 'tag-items'

// why(invariant): the facts of an inbox item come back from the database as unknown values, so an unknown step is dropped, and an item from before the steps existed falls back to tagging, as it did then.
export function knownAllowanceSteps(raw: unknown): AllowanceStep[] {
  const known = (Array.isArray(raw) ? raw : []).filter(
    (s): s is AllowanceStep => typeof s === 'string' && Object.hasOwn(ALLOWANCE_STEP_COPY, s),
  )
  return known.length > 0 ? known : [TAGGING]
}

// why(invariant): the item names the first two ways to answer many items at once, then tagging one by one, and tagging only when the server named it: otherwise the worklist it points to is empty.
export function allowanceItemSteps(steps: readonly AllowanceStep[]): AllowanceStep[] {
  return [...steps.filter((s) => s !== TAGGING).slice(0, 2), ...steps.filter((s) => s === TAGGING)]
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export function allowanceStepSentences(steps: readonly AllowanceStep[]): string[] {
  return steps.map((s, i) => {
    const { text } = ALLOWANCE_STEP_COPY[s]
    if (steps.length === 1) return `${capital(text)}.`
    if (i === 0) return `First, ${text}.`
    return s === TAGGING ? `Last, ${text}.` : `Then ${text}.`
  })
}

const usd = (v: string) => Number(v).toLocaleString('en-US', { style: 'currency', currency: 'USD' })

// why(invariant): `atLeast` when some of the person's usage on no project has no price, so the open amount is a floor.
export function allowanceAskLine(ask: Pick<AllowanceAsk, 'open_usd' | 'allowance_usd' | 'steps'>, atLeast = false): string {
  const steps = allowanceStepSentences(allowanceItemSteps(ask.steps)).join(' ')
  return `${atLeast ? 'At least ' : ''}${usd(ask.open_usd)} of your usage this month still needs a project, over the ${usd(ask.allowance_usd)} base allowance. Nothing is blocked. ${steps}`
}
