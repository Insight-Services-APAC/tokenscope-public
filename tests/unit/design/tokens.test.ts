import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TOOL_LANE_COLOUR, toolColour } from '../../../app/components/usage/tool-colours'

const css = readFileSync(join(__dirname, '../../../app/assets/css/brand-tokens.css'), 'utf8')

const token = (name: string): string => {
  const hex = css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1]
  if (!hex) throw new Error(`no hex token --${name}`)
  return hex
}

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

describe('UX refresh colour tokens', () => {
  it.each([
    ['pill-over-ink', 'pill-over-bg'],
    ['pill-heading-ink', 'pill-heading-bg'],
    ['pill-ok-ink', 'pill-ok-bg'],
    ['pill-rising-ink', 'white'],
    ['pill-heading-ink', 'warn-bg'],
    ['real-cost', 'white'],
    ['use', 'white'],
    ['heading', 'white'],
    ['rag-red', 'paper'],
    ['carbon-3', 'paper'],
  ])('text in --%s on --%s reads at 4.5:1', (ink, ground) => {
    expect(contrast(token(ink), token(ground))).toBeGreaterThanOrEqual(4.5)
  })

  // why(invariant): a bar or column is told apart from the card at 3:1. --tool-other is the agreed grey and falls short, so it must always sit beside its name and amount.
  it.each(['use', 'over', 'heading', 'real-cost', 'tool-claude', 'tool-copilot', 'tool-codex', 'tool-m365'])('a mark in --%s stands out on white at 3:1', (name) => {
    expect(contrast(token(name), token('white'))).toBeGreaterThanOrEqual(3)
  })
})

describe('toolColour', () => {
  it('reads a tool class or a stored tool id from the one map, and anything else as other', () => {
    expect(toolColour('github-copilot')).toBe(TOOL_LANE_COLOUR['github-copilot'])
    expect(toolColour('claude-code')).toBe(TOOL_LANE_COLOUR.claude)
    expect(toolColour('a-new-tool')).toBe(TOOL_LANE_COLOUR.other)
    expect(toolColour('__proto__')).toBe(TOOL_LANE_COLOUR.other)
    for (const value of Object.values(TOOL_LANE_COLOUR)) expect(token(value.slice(6, -1))).toMatch(/^#/)
  })
})
