import { describe, it, expect } from 'vitest'
import { pickSuggestion, suggestionReason, type SuggestionCandidate } from '../../../shared/usage/project-suggestion'

const c = (id: string, n: number, bookable = true): SuggestionCandidate => ({
  project_id: id,
  project_code: `P-${id}`,
  project_name: `Project ${id}`,
  n,
  bookable,
})

describe('pickSuggestion: the one fixed rule', () => {
  it('suggests the majority project when at least 3 tags and 70 percent agree', () => {
    expect(pickSuggestion([c('a', 8), c('b', 1)])).toMatchObject({ project_id: 'a', matched: 8, of: 9 })
    expect(pickSuggestion([c('a', 7), c('b', 3)])).toMatchObject({ project_id: 'a', matched: 7, of: 10 })
  })

  it('needs at least 3 earlier tags', () => {
    expect(pickSuggestion([c('a', 2)])).toBeNull()
    expect(pickSuggestion([c('a', 3)])).toMatchObject({ matched: 3, of: 3 })
  })

  it('needs a clear majority: 69 percent is not enough', () => {
    expect(pickSuggestion([c('a', 69), c('b', 31)])).toBeNull()
    expect(pickSuggestion([c('a', 2), c('b', 1)])).toBeNull()
  })

  it('never suggests a project the person can no longer book to, and does not fall back to the rest', () => {
    expect(pickSuggestion([c('a', 9, false), c('b', 1)])).toBeNull()
  })

  it('counts every tagged project in the share, bookable or not', () => {
    expect(pickSuggestion([c('a', 7), c('gone', 3, false)])).toMatchObject({ project_id: 'a', of: 10 })
    expect(pickSuggestion([c('a', 6), c('gone', 4, false)])).toBeNull()
  })

  it('returns nothing for an empty history', () => {
    expect(pickSuggestion([])).toBeNull()
  })
})

describe('suggestionReason', () => {
  it('says how many of how many, in the person\'s terms', () => {
    expect(suggestionReason({ matched: 8, of: 9 }, 'device')).toBe(
      '8 of your 9 sessions tagged in the last 30 days on this device went to this project',
    )
    expect(suggestionReason({ matched: 5, of: 6 }, 'tool-day')).toContain('5 of your 6 provider days')
  })
})
