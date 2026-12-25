import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FINDING_WORDS, findingWords } from '../../../app/components/usage/finding-titles'
import type { Finding } from '../../../shared/schemas/usage'

const detectors = readFileSync('server/usage/insights.ts', 'utf8')
const keys = [...detectors.matchAll(/^\s+id: '([a-z0-9-]+)',$/gm)].map((m) => m[1]!)

const finding = (id: string, evidence: Finding['evidence']): Finding => ({ id, severity: 'low', group: 'tool-mastery', headline: 'Your server words.', evidence, related_levers: ['R1'], estimated_monthly_savings_usd: null })

describe('the page words for each finding', () => {
  it('has words for every key a detector can give, and none for a key that is gone', () => {
    expect(keys.length).toBeGreaterThanOrEqual(10)
    expect(Object.keys(FINDING_WORDS).sort()).toEqual([...new Set(keys)].sort())
  })

  it('speaks as the person, never to them', () => {
    for (const id of keys) {
      const { title, detail } = findingWords(finding(id, {}))
      expect(`${title} ${detail}`).not.toMatch(/\byour?\b|—/i)
    }
  })

  it('names the model, its share and how many there were', () => {
    expect(findingWords(finding('model-concentration', { top_model: 'claude-opus-4-1', top_share: 0.92, distinct_models: 3 })).title).toMatch(/Opus.* did 92% of my work, across 3 models$/)
  })
})
