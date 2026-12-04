export const DIRECTORY_READ_REFRESH_HOURS = 16
export const DIRECTORY_READ_MARGIN_HOURS = 48

export type DirectoryReadState = 'healthy' | 'stale' | 'never'

export function directoryReadStaleAfterHours(): number {
  return DIRECTORY_READ_REFRESH_HOURS + DIRECTORY_READ_MARGIN_HOURS
}

export function directoryReadState(readAt: string | null, nowIso: string): DirectoryReadState {
  if (!readAt) return 'never'
  const ageH = (new Date(nowIso).getTime() - new Date(readAt).getTime()) / 3_600_000
  return ageH <= directoryReadStaleAfterHours() ? 'healthy' : 'stale'
}

export function directoryReadWords(readAt: string | null, nowIso: string, ago: (iso: string, now: string) => string): { status: 'ok' | 'problem' | 'unknown'; summary: string } {
  const state = directoryReadState(readAt, nowIso)
  if (state === 'never' || !readAt) return { status: 'unknown', summary: 'the company directory has not been read yet' }
  if (state === 'healthy') return { status: 'ok', summary: `company directory read ${ago(readAt, nowIso)}` }
  return { status: 'problem', summary: `company directory last read ${ago(readAt, nowIso)}, more than ${directoryReadStaleAfterHours()} hours ago` }
}
