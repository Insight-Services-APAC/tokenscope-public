// why(invariant): a month that is only a floor can be known to be higher than another, never lower or the same.
export function monthChange(now: number, then: number, before: string, floor: boolean): string | null {
  const change = (now / then - 1) * 100
  if (floor) return change >= 1 ? `At least ${Math.floor(change)}% more than ${before}` : null
  const pct = Math.round(change)
  return pct === 0 ? `The same as ${before}` : `${Math.abs(pct)}% ${pct < 0 ? 'less' : 'more'} than ${before}`
}
