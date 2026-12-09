import { createError } from 'h3'
import { AGENT_SECTION_MONTHS, shiftMonth } from './project-agents-section'

// why(invariant): the agent read covers the twelve months the section shows, so a month before them is refused rather than read; a month that has not begun is let through and the section answers this month.
export function requireAgentMonthInRange(month: string | undefined, today: string): void {
  if (month === undefined) return
  const floor = shiftMonth(today.slice(0, 7), -(AGENT_SECTION_MONTHS - 1))
  if (month >= floor) return
  throw createError({
    statusCode: 400,
    statusMessage: `month: the agents panel covers ${floor} onward`,
    data: { type: 'https://tokenscope.example.com/errors/validation', title: 'Invalid request', status: 400, detail: `month: the agents panel covers ${floor} onward` },
  })
}
