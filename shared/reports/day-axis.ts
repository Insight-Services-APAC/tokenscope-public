const DAY_MS = 86_400_000

function parseDay(day: string): number {
  const ms = Date.parse(`${day}T00:00:00.000Z`)
  if (Number.isNaN(ms)) throw new Error(`not a YYYY-MM-DD UTC day: ${day}`)
  return ms
}

export function denseDays(endDay: string, count: number): string[] {
  if (!Number.isFinite(count) || count <= 0) return []
  const end = parseDay(endDay)
  const out: string[] = []
  for (let i = count - 1; i >= 0; i--) {
    out.push(new Date(end - i * DAY_MS).toISOString().slice(0, 10))
  }
  return out
}

export interface DayAxisInput {
  endDay: string
  days: number
  partialDay?: string | null
  presentDays?: Iterable<string>
}

export function dayAxis(input: DayAxisInput): { days: string[]; partialDay: string | null } {
  const days = denseDays(input.endDay, input.days)
  const p = input.partialDay ?? null
  if (!p || p <= input.endDay) return { days, partialDay: null }
  const present = new Set(input.presentDays ?? [])
  if (!present.has(p)) return { days, partialDay: null }
  return { days: [...days, p], partialDay: p }
}

export function padOnto<T extends { day: string }>(
  rows: ReadonlyArray<T>,
  axis: ReadonlyArray<string>,
  zero: (day: string) => T,
): T[] {
  const byDay = new Map(rows.map((r) => [r.day, r]))
  return axis.map((day) => byDay.get(day) ?? zero(day))
}
