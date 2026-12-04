const DAY_MS = 86_400_000

function iso(d: Date): string {
  return d.toISOString()
}

function monthStart(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`
}

function nextMonthStart(d: Date): string {
  const n = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
  return monthStart(n)
}

export interface ArchiveWindow {
  cold: string
  hot: string
  coldPartition: string
  coldMonthStart: string
  coldMonthEnd: string
  hotMonthStart: string
}

export function archiveWindow(now: Date = new Date()): ArchiveWindow {
  const coldDate = new Date(now.getTime() - 75 * DAY_MS)
  const hotDate = new Date(now.getTime() - 5 * DAY_MS)
  const y = coldDate.getUTCFullYear()
  const m = String(coldDate.getUTCMonth() + 1).padStart(2, '0')

  return {
    cold: iso(new Date(Date.UTC(y, coldDate.getUTCMonth(), coldDate.getUTCDate(), 12, 0, 0))),
    hot: iso(
      new Date(
        Date.UTC(hotDate.getUTCFullYear(), hotDate.getUTCMonth(), hotDate.getUTCDate(), 12, 0, 0),
      ),
    ),
    coldPartition: `attribution_record_${y}_${m}`,
    coldMonthStart: monthStart(coldDate),
    coldMonthEnd: nextMonthStart(coldDate),
    hotMonthStart: monthStart(hotDate),
  }
}
