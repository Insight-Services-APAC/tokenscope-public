const ANTHROPIC = 'anthropic-analytics-api'
const GITHUB_SEAT = 'copilot-seat'

export function unmatchedSourceLabel(source: string): string {
  if (source === ANTHROPIC) return 'Anthropic, no organisation recorded'
  if (source.startsWith(`${ANTHROPIC}:`)) {
    const id = source.slice(ANTHROPIC.length + 1).trim()
    return id ? `Anthropic organisation ${id}` : 'Anthropic, no organisation recorded'
  }
  if (source.startsWith(`${GITHUB_SEAT}:`)) {
    const login = source.slice(GITHUB_SEAT.length + 1).trim()
    return login && login !== 'unknown'
      ? `GitHub Copilot seats, organisation ${login}`
      : 'GitHub Copilot seats, no organisation recorded'
  }
  return 'Another source'
}
