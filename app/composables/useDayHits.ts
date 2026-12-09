export interface DayHitBox {
  day: string
  x: number
  width: number
}

export function dayAtPoint(
  hits: readonly DayHitBox[],
  clientX: number,
  box: { left: number; width: number },
  viewWidth: number,
): string | null {
  if (!(box.width > 0)) return null
  const vx = ((clientX - box.left) / box.width) * viewWidth
  const inside = hits.filter((h) => vx >= h.x && vx <= h.x + h.width)
  // why(invariant): boxes that touch or overlap resolve to the nearest day centre, never the first listed
  const centre = (h: DayHitBox) => Math.abs(vx - (h.x + h.width / 2))
  return inside.sort((a, b) => centre(a) - centre(b))[0]?.day ?? null
}

export function pickDay(
  e: MouseEvent,
  hits: readonly DayHitBox[],
  viewWidth: number,
  emitDay: (day: string) => void,
): void {
  const svg = e.currentTarget as SVGSVGElement | null
  if (!svg) return
  if ((e.target as Element | null)?.closest?.('[data-day]')) return
  const r = svg.getBoundingClientRect()
  const day = dayAtPoint(hits, e.clientX, { left: r.left, width: r.width }, viewWidth)
  if (day) emitDay(day)
}
