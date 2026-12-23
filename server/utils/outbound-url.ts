const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export type OutboundUrlProblem = 'not-a-url' | 'not-https' | 'has-extras'

// why(security): an address the installer sets is https (http only for localhost) and carries no credentials, query or fragment.
export function parseOutboundUrl(raw: string): { url: URL } | { problem: OutboundUrlProblem } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { problem: 'not-a-url' }
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return { problem: 'not-https' }
  if (url.username || url.password || url.search || url.hash) return { problem: 'has-extras' }
  return { url }
}
