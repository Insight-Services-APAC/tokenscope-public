import { shiftUtcDay, type ServerClock } from '#shared/reports/clock'

export function rollingTrendWindow(clock: ServerClock, days: number): { from: string; to: string } {
  const to = clock.settledThrough
  return { from: shiftUtcDay(to, -(days - 1)), to }
}
