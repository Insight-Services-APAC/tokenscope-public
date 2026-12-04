export const DEFAULT_DETAIL_MONTHS = 13

export function providerDetailNote(months: number = DEFAULT_DETAIL_MONTHS): string {
  return `Model and person detail is kept for ${months} months. Totals by Business Unit go further back.`
}

export const PROVIDER_DETAIL_NOTE = providerDetailNote(DEFAULT_DETAIL_MONTHS)

export interface DetailWindow {
  startDate: string
  endDate: string
  detailFrom: string | null
  detailNote: string | null
  retired: boolean
}

export function clipToDetailFloor(
  startDate: string,
  endDate: string,
  floor: string | null,
  retentionMonths: number = DEFAULT_DETAIL_MONTHS,
): DetailWindow {
  if (floor === null || startDate >= floor) {
    return { startDate, endDate, detailFrom: null, detailNote: null, retired: false }
  }
  const retired = endDate <= floor
  const start = floor < endDate ? floor : endDate
  return { startDate: start, endDate, detailFrom: floor, detailNote: providerDetailNote(retentionMonths), retired }
}
