import { isRealUtcDay } from '../schemas/activity'
import { formatMonthWords } from '../format/month-words'
import type { SettlingState } from './types'

export function settlingPill(state: SettlingState): string {
  switch (state) {
    case 'estimated':
      return 'Estimated'
    case 'settling':
      return 'Settling'
    case 'settled':
      return 'Provisional'
  }
  return 'Provisional'
}

export function settlingDescriptor(state: SettlingState, settlesAt?: string): string {
  switch (state) {
    case 'estimated':
      return 'month in progress'
    case 'settling': {
      const until = settlesAt ? settlingDay(settlesAt) : ''
      return until ? `provisional until ${until}` : 'provisional'
    }
    case 'settled':
      return 'past settling horizon — provisional (no close run)'
  }
  return ''
}

export function settlingDay(value: string): string {
  const day = value.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isRealUtcDay(day)) return ''
  return formatMonthWords(
    'en-GB',
    { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' },
    Date.parse(`${day}T00:00:00.000Z`),
  )
}
