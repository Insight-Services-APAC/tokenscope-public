import { z } from 'zod'
import { displayText } from './display-text'
import { isRealUtcDay } from './activity'
import type { AgentListRow } from '../agent-cost/types'

export const AGENT_NAME_MAX = 200
export const MANUAL_AGENT_KINDS = ['copilot-studio', 'microsoft-365'] as const
export type ManualAgentKind = (typeof MANUAL_AGENT_KINDS)[number]

export const AgentDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealUtcDay, { message: 'not a real calendar day' })

export const AgentIdParam = z.string().uuid()

export const AgentLinkBody = z.object({
  projectId: z.string().uuid(),
  fromDay: AgentDay.optional(),
})

export const AgentUnlinkBody = z.object({
  fromDay: AgentDay.optional(),
})

export const ManualAgentBody = z.object({
  name: displayText(AGENT_NAME_MAX, { trim: true }),
  kind: z.enum(MANUAL_AGENT_KINDS),
  projectId: z.string().uuid(),
})

export const AgentProjectSearchQuery = z.object({
  q: z.string().trim().max(100).optional(),
})

export const AgentPartBody = z.enum(['build', 'support']).nullable()

export interface AgentReadStatus {
  deliveredThrough: string | null
  firstTaggedDay: string | null
  lastRunAt: string | null
  lastOutcome: string | null
  lastDetail: string | null
}

export interface AgentListResponse {
  today: string
  total: number
  agents: AgentListRow[]
  readStatus: AgentReadStatus | null
}

export interface AgentProjectOption {
  id: string
  code: string
  name: string
  regionCode: string
}

export const AGENT_KIND_LABEL: Record<string, string> = {
  foundry: 'Foundry',
  'copilot-studio': 'Copilot Studio',
  'microsoft-365': 'Microsoft 365',
}
