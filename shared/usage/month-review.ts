export type HabitId = 'on-project' | 'cache-reuse' | 'right-sized'
export type HabitTrend = 'up' | 'down' | 'same' | 'new'
export type ReviewTone = 'good' | 'steady' | 'plain' | 'first'

export interface ReviewHabit {
  id: HabitId
  share: number
  previous_share: number | null
}

export const HABIT_LABELS: Record<HabitId, string> = {
  'on-project': 'Counted on a project',
  'cache-reuse': 'Keeping context warm',
  'right-sized': 'Right-sized models',
}

export const HABIT_NOTES: Partial<Record<HabitId, string>> = {
  'cache-reuse': 'of cache spend reusing context',
  'right-sized': 'of spend on lighter models',
}

export const HABIT_MIN_POINTS = 2

export const pct = (share: number): number => Math.round(share * 100)

// why(invariant): a habit moves only when its shown whole percent moves by at least two points, so a rounding wobble is never called an improvement or a slip.
export function habitTrend(h: Pick<ReviewHabit, 'share' | 'previous_share'>): HabitTrend {
  if (h.previous_share == null) return 'new'
  const d = pct(h.share) - pct(h.previous_share)
  return d >= HABIT_MIN_POINTS ? 'up' : d <= -HABIT_MIN_POINTS ? 'down' : 'same'
}

// why(invariant): with no earlier month to compare, there is nothing to praise or slip: the review is the person's first month.
export function reviewTone(habits: readonly ReviewHabit[], hasPrevious = true, thin = false): { tone: ReviewTone; improved: number } {
  if (!hasPrevious) return { tone: 'first', improved: 0 }
  if (thin) return { tone: 'plain', improved: 0 }
  const trends = habits.map(habitTrend)
  const improved = trends.filter((t) => t === 'up').length
  if (improved >= 2) return { tone: 'good', improved }
  return { tone: trends.includes('down') ? 'plain' : 'steady', improved }
}

export type RecapForm = 'full' | 'line'

// why(invariant): the form follows the server's first_view until the page has latched one, so the server HTML and the hydrated page agree, and a later refresh never folds the review the reader is looking at.
export function recapForm(latched: boolean | null, firstView: boolean | undefined): RecapForm {
  return (latched ?? firstView) === true ? 'full' : 'line'
}
