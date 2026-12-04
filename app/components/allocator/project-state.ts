import { fmtUtcDay } from '../../composables/useFormat'

export interface ProjectStateInput {
  project_id: string | null
  project_end_date?: string | null
  project_ended?: boolean
}

export interface ProjectState {
  badge: { kind: 'neutral' | 'rag-amber'; label: string } | null
  status: string
}

export function projectState(f: ProjectStateInput): ProjectState {
  if (!f.project_id) return { badge: null, status: '—' }
  if (f.project_ended) return { badge: { kind: 'neutral', label: 'Ended' }, status: 'Ended' }
  if (f.project_end_date) {
    const words = `Ends ${fmtUtcDay(f.project_end_date, { year: true })}`
    return { badge: { kind: 'rag-amber', label: words }, status: words }
  }
  return { badge: null, status: 'Active, no end date' }
}

export function regionWords(f: { region_name?: string | null; region_code: string | null }): string {
  return f.region_name ?? f.region_code?.toUpperCase() ?? '—'
}
