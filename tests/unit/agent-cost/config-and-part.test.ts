import { describe, it, expect } from 'vitest'
import { agentCostConfig, agentCostConfigState, agentCostOn } from '../../../server/agent-cost/config'
import { foundryAccountName, partOfKind, type AgentPartMappingRow } from '../../../shared/agent-cost/types'

const URL_OK = 'https://acct.blob.core.windows.net/exports'

describe('agent cost config', () => {
  it('is off when the container URL is unset or blank', () => {
    expect(agentCostConfig({})).toBeNull()
    expect(agentCostOn({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: '  ' })).toBe(false)
    expect(agentCostConfigState({})).toEqual({ state: 'off' })
  })

  it('reads an https URL and trims the path slashes', () => {
    expect(agentCostConfig({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: `${URL_OK}/`, NUXT_AGENT_COST_EXPORT_PATH: '/cost/daily/' })).toEqual({
      containerUrl: URL_OK,
      path: 'cost/daily',
    })
    expect(agentCostConfig({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: URL_OK })?.path).toBe('')
  })

  it('allows http only to localhost and 127.0.0.1', () => {
    expect(agentCostOn({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: 'http://127.0.0.1:10000/dev/exports' })).toBe(true)
    expect(agentCostOn({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: 'http://localhost:10000/exports' })).toBe(true)
    expect(agentCostOn({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: 'http://acct.blob.core.windows.net/exports' })).toBe(false)
  })

  it('treats a set but unusable value as off and says why', () => {
    expect(agentCostConfigState({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: 'not a url' }).state).toBe('invalid')
    expect(agentCostConfigState({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: 'ftp://x/y' }).state).toBe('invalid')
    expect(agentCostConfigState({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: `${URL_OK}?sv=2024&sig=abc` }).state).toBe('invalid')
    expect(agentCostConfigState({ NUXT_AGENT_COST_EXPORT_CONTAINER_URL: 'https://u:p@acct.blob.core.windows.net/x' }).state).toBe('invalid')
  })
})

describe('partOfKind', () => {
  const mapping: AgentPartMappingRow[] = [
    { label: 'Development', part: 'build' },
    { label: 'Support and operations', part: 'support' },
    { label: 'Workshops', part: null },
  ]
  it('maps a listed kind, case-insensitively', () => {
    expect(partOfKind('development', mapping)).toBe('build')
    expect(partOfKind('  SUPPORT AND OPERATIONS ', mapping)).toBe('support')
  })
  it('gives not-given for unset parts, free text and no kind', () => {
    expect(partOfKind('workshops', mapping)).toBe('not-given')
    expect(partOfKind('made-up thing', mapping)).toBe('not-given')
    expect(partOfKind('', mapping)).toBe('not-given')
    expect(partOfKind('   ', mapping)).toBe('not-given')
    expect(partOfKind(null, mapping)).toBe('not-given')
    expect(partOfKind(undefined, mapping)).toBe('not-given')
  })
})

describe('foundryAccountName', () => {
  it('returns the account segment of a full Foundry resource id', () => {
    expect(foundryAccountName('/subscriptions/9a1e0000-0000-4000-8000-000000000001/resourcegroups/rg/providers/microsoft.cognitiveservices/accounts/claims-ai')).toBe('claims-ai')
  })
  it('returns null for a hand-added agent with no resource', () => {
    expect(foundryAccountName(null)).toBeNull()
  })
})
