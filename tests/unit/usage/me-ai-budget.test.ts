import { describe, it, expect } from 'vitest'
import { aiToolClassOf, leftFigure } from '../../../shared/usage/me-ai-budget'

describe('aiToolClassOf', () => {
  it('sorts tool names into Claude, GitHub Copilot, Microsoft and other', () => {
    expect(aiToolClassOf('claude-code')).toBe('claude')
    expect(aiToolClassOf('claude-cowork')).toBe('claude')
    expect(aiToolClassOf('copilot-cli')).toBe('github-copilot')
    expect(aiToolClassOf('copilot-agent')).toBe('github-copilot')
    expect(aiToolClassOf('m365-copilot')).toBe('m365-copilot')
    expect(aiToolClassOf('something-else')).toBe('other')
  })
})

describe('leftFigure', () => {
  it('has no figure without a limit: nothing is invented', () => {
    expect(leftFigure(null, 10)).toBeNull()
    expect(leftFigure(undefined, 10)).toBeNull()
    expect(leftFigure(0, 10)).toBeNull()
    expect(leftFigure(Number.NaN, 10)).toBeNull()
  })

  it('says what is left of the limit', () => {
    expect(leftFigure(250, 142.6)).toMatchObject({ leftUsd: 107.4, overUsd: 0, pct: 57 })
  })

  it('caps the bar at 100 and reports the overage, never a negative left', () => {
    expect(leftFigure(100, 130)).toMatchObject({ leftUsd: 0, overUsd: 30, pct: 100 })
  })
})
