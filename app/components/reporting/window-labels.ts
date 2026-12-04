import type { CostCentreWindow } from '#shared/schemas/cost-centres'

function monthEnd(month: string): string | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month)
  if (!m) return null
  const year = Number(m[1])
  const mo = Number(m[2])
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!
  return `${m[1]}-${m[2]}-${String(days).padStart(2, '0')}`
}

export function monthLabel(m: string): string {
  const d = new Date(`${m}-01T00:00:00.000Z`)
  return Number.isNaN(d.getTime())
    ? m
    : d.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

export function ownerWindowLabel(w: CostCentreWindow | null | undefined): string {
  if (!w) return ''
  if (w.month && w.from === `${w.month}-01` && w.to === monthEnd(w.month)) return monthLabel(w.month)
  if (w.runs_to_now && w.from.endsWith('-01') && w.from.slice(0, 7) === w.to.slice(0, 7)) {
    return `${monthLabel(w.from.slice(0, 7))} to date`
  }
  return `${w.from} → ${w.to}`
}

const QUARTER_START = /^(\d{4})-(01|04|07|10)-01$/
const QUARTER_END: Record<string, string> = { '01': '03-31', '04': '06-30', '07': '09-30', '10': '12-31' }

export function quarterLabel(from: string, to: string): string | null {
  const m = QUARTER_START.exec(from)
  if (!m) return null
  const [, year, startMonth] = m
  if (to !== `${year}-${QUARTER_END[startMonth!]}`) return null
  return `Q${(Number(startMonth) - 1) / 3 + 1} ${year}`
}
