// why(invariant): a day the agents' export has not delivered yet is not zero spend. A sparkline draws up to the last full day and closes on the first still-filling day as the one partial point, never as a dip; both project pages use this one rule.
export function closeOnFillingDay(
  settled: readonly number[],
  firstDay: string,
  stillFilling: readonly string[],
  lastDay: string,
  byDay: ReadonlyMap<string, number>,
): { data: number[]; partial: boolean } | null {
  const days = stillFilling.filter((d) => d >= firstDay && d <= lastDay).sort()
  const first = days[0]
  if (first === undefined) return null
  const cut = Math.floor((Date.parse(`${first}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / 86_400_000)
  return { data: [...settled.slice(0, Math.min(cut, settled.length)), byDay.get(first) ?? 0], partial: true }
}
