import { createError, type H3Event } from 'h3'
import { agentCostOn } from './config'

export function requireAgentCostOn(_event: H3Event): void {
  if (!agentCostOn()) throw createError({ statusCode: 404, statusMessage: 'Not Found' })
}
