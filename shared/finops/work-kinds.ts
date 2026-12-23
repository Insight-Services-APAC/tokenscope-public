import type { WorkKind } from '../usage/provider-capabilities'

export type MoneyRowKey = WorkKind | 'unsplit'

export interface MoneyRow {
  key: MoneyRowKey
  usd: number
  people: number
  // why(invariant): present when some of this usage has no price, so `usd` is a floor.
  lower_bound?: true
}

export interface MoneyByWorkBody {
  leverDay: string | null
  usd: number
  people: number
  lower_bound?: true
  rows: MoneyRow[]
}

interface WorkCopy {
  name: string
  tools: string
  advice: string
  link?: { label: string; href: string }
}

export const WORK_COPY: Record<MoneyRowKey, WorkCopy> = {
  coding: {
    name: 'Writing code',
    tools: 'Claude Code, GitHub Copilot in the CLI and IDE, Codex',
    advice: 'Start with the levers below.',
  },
  review: {
    name: 'Code review',
    tools: 'GitHub Copilot code review',
    advice: 'Use a lower review effort where it is enough, and review once when a pull request is ready, not on every push.',
    link: {
      label: 'Review settings on GitHub',
      href: 'https://docs.github.com/en/copilot/how-tos/copilot-on-github/set-up-copilot/configure-code-review',
    },
  },
  agents: {
    name: 'Coding agents',
    tools: 'GitHub Copilot coding agent',
    advice: 'Compare it with the pull requests the agent got merged, and give it the kinds of task that get there.',
  },
  knowledge: {
    name: 'Knowledge work',
    tools: 'Claude chat, Cowork and Office, Microsoft 365 Copilot',
    advice: 'These tools give a cost without the task, so ask the teams that use them most what the work is.',
  },
  unsplit: {
    name: 'Not split by kind of work',
    tools: 'Mostly GitHub Copilot days with one total, or usage with no price',
    advice: 'The provider gave one amount for the day, or the usage has no price yet, so it cannot be placed in a row above.',
  },
}
