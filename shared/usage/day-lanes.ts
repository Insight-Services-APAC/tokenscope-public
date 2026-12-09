export const MINUTES_PER_DAY = 1440
export const NO_PROJECT_LABEL = 'No project'
export const NO_USAGE_LABEL = 'No usage this day'

export interface DaySpanInput {
  id: string
  firstAt: string
  lastAt: string
  projectKey: string | null
  windows?: readonly number[]
}

export interface DayLaneSession {
  id: string
  startMin: number
  endMin: number
  lane: number
  projectKey: string | null
}

export interface BusiestStretch {
  peak: number
  startMin: number
  endMin: number
  sessionIds: string[]
}

export interface LeadPart {
  text: string
  strong?: boolean
}

// why(invariant): the minimum is for drawing and lane room only; concurrency uses the observed bounds
const MIN_VISIBLE_MINUTES = 1
export const WINDOW_MINUTES = 15
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten']

export function clipToDay(day: string, firstAt: string, lastAt: string): { startMin: number; endMin: number } | null {
  const base = Date.parse(`${day}T00:00:00.000Z`)
  const a = (Date.parse(firstAt) - base) / 60_000
  const b = (Date.parse(lastAt) - base) / 60_000
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  if (hi < 0 || lo >= MINUTES_PER_DAY) return null
  const startMin = Math.max(0, lo)
  const endMin = Math.min(MINUTES_PER_DAY, hi)
  return { startMin, endMin }
}

export function packLanes(day: string, spans: readonly DaySpanInput[]): DayLaneSession[] {
  const clipped = spans
    .map((s) => ({ s, c: clipToDay(day, s.firstAt, s.lastAt) }))
    .filter((x): x is { s: DaySpanInput; c: { startMin: number; endMin: number } } => x.c !== null)
    .sort((a, b) => a.c.startMin - b.c.startMin || a.c.endMin - b.c.endMin || (a.s.id < b.s.id ? -1 : 1))
  const room = (x: { s: DaySpanInput; c: { startMin: number; endMin: number } }) => {
    const w = x.s.windows ?? []
    return {
      from: Math.min(x.c.startMin, ...w),
      to: Math.max(x.c.endMin, x.c.startMin + MIN_VISIBLE_MINUTES, ...w.map((m) => m + WINDOW_MINUTES)),
    }
  }
  // why(invariant): a lane is taken for the whole of a session's drawn room, its 15-minute marks included, so one session's marks never cover another's
  const roomed = clipped.map((x) => ({ ...x, r: room(x) })).sort((a, b) => a.r.from - b.r.from || a.r.to - b.r.to || (a.s.id < b.s.id ? -1 : 1))
  const laneEnds: number[] = []
  return roomed.map(({ s, c, r }) => {
    let lane = laneEnds.findIndex((end) => end <= r.from)
    if (lane === -1) lane = laneEnds.length
    laneEnds[lane] = r.to
    return { id: s.id, startMin: c.startMin, endMin: c.endMin, lane, projectKey: s.projectKey }
  })
}


export interface DayWorkInput {
  id: string
  windows: readonly number[]
}

export function busiestStretch(work: readonly DayWorkInput[]): BusiestStretch | null {
  const byWindow = new Map<number, string[]>()
  for (const s of work) {
    for (const w of new Set(s.windows)) {
      const held = byWindow.get(w) ?? []
      held.push(s.id)
      byWindow.set(w, held)
    }
  }
  const starts = [...byWindow.keys()].sort((a, b) => a - b)
  let peak = 0
  for (const w of starts) peak = Math.max(peak, byWindow.get(w)!.length)
  if (peak === 0) return null
  const first = starts.find((w) => byWindow.get(w)!.length === peak)!
  const key = (w: number) => [...(byWindow.get(w) ?? [])].sort().join('|')
  const held = key(first)
  let end = first + WINDOW_MINUTES
  // why(invariant): the stretch is the run of consecutive 15-minute windows in which the same sessions work at the peak, never shorter than one window, so what the lead says of them holds for the whole stretch
  while (key(end) === held) end += WINDOW_MINUTES
  return { peak, startMin: first, endMin: end, sessionIds: [...byWindow.get(first)!].sort() }
}

export function activeMinutes(windows: readonly number[]): number {
  return new Set(windows).size * WINDOW_MINUTES
}

export function fmtActive(min: number): string {
  const h = Math.floor(min / 60)
  const m = min % 60
  if (h > 0 && m > 0) return `${h} h ${m} m`
  return h > 0 ? `${h} h` : `${m} m`
}

export function fmtMinute(min: number): string {
  const m = Math.min(MINUTES_PER_DAY, Math.max(0, Math.round(min)))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

function word(n: number): string {
  return WORDS[n] ?? String(n)
}

export function dayLead(
  sessionCount: number,
  stretch: BusiestStretch | null,
  projectOf: (id: string) => { key: string | null; name: string },
): LeadPart[] {
  if (!stretch) {
    return [{ text: sessionCount === 0 ? 'No sessions were recorded on this day.' : 'No session recorded usage on this day.' }]
  }
  if (stretch.peak === 1) {
    return [{ text: sessionCount === 1 ? 'You ran one session.' : 'You ran one session at a time.' }]
  }
  const parts: LeadPart[] = [
    { text: 'You ran up to ' },
    { text: `${stretch.peak} sessions at once`, strong: true },
    { text: ` between ${fmtMinute(stretch.startMin)} and ${fmtMinute(stretch.endMin)}.` },
  ]
  const counts = new Map<string, { n: number; name: string }>()
  for (const id of stretch.sessionIds) {
    const p = projectOf(id)
    if (p.name === NO_USAGE_LABEL) continue
    const k = p.key ?? ''
    const cur = counts.get(k) ?? { n: 0, name: p.name }
    cur.n++
    counts.set(k, cur)
  }
  const top = [...counts.values()].sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : 1))[0]
  if (top && top.n >= 2) {
    const where = top.name === NO_PROJECT_LABEL ? 'not on a project' : `on ${top.name}`
    const who = top.n === stretch.sessionIds.length ? `All ${word(top.n).toLowerCase()} were` : `${word(top.n)} were`
    parts.push({ text: ` ${who} ${where}.` })
  }
  return parts
}
