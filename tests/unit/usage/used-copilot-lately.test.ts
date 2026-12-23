// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { usedCopilotLately } from '../../../server/usage/spend'

const NOW = new Date('2026-01-15T10:00:00Z')

describe('usedCopilotLately', () => {
  it.each([
    ['GitHub reported a day this month', [], '2026-01-03', true],
    ['only last month, across the year end: this month may be the part that is missing', [], '2025-12-01', true],
    ['the month before last', [], '2025-11-30', false],
    ['a Copilot tool sent usage this month and GitHub reported nothing', ['claude-code', 'copilot-cli'], null, true],
    ['Microsoft 365 Copilot is not GitHub Copilot', ['m365-copilot', 'codex'], null, false],
    ['no usage at all', [], null, false],
  ])('%s', (_n, tools, lastDay, expected) => {
    expect(usedCopilotLately(tools, lastDay, NOW)).toBe(expected)
  })
})
