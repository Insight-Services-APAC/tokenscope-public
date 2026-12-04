function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export function formatLifecycleHours(hours: number): string {
  return count(hours, 'hour', 'hours')
}

export function formatLifecycleDays(days: number): string {
  return count(days, 'day', 'days')
}
