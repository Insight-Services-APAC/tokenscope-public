// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/endpoint-guard.mjs. Re-generate with: npm run sync:copilot-plugin
export function isLoopbackHostname(hostname) {
  const h = (hostname || '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
}

function endpointError(reason, message) {
  const err = new Error(message)
  // why(security): a value-free classification: callers validating server-supplied input log reason, never message.
  err.reason = reason
  return err
}

// why(security): never keep the original error as a cause: Node prints the cause chain, so the rejected value would reach a clear-text sink.
export function unsafeEndpointError(label, err) {
  const reason = typeof err?.reason === 'string' ? err.reason : 'invalid'
  const out = new Error(`${label} is unsafe (${reason})`)
  out.reason = reason
  return out
}

export function assertSafeEndpoint(urlStr, { allowLoopback = false } = {}) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) {
    throw endpointError('empty', 'endpoint is empty')
  }
  const trimmed = urlStr.trim()
  if (trimmed.startsWith('-')) {
    throw endpointError(
      'leading-dash',
      `endpoint must not start with '-' (would be read as a flag): ${trimmed.slice(0, 60)}`,
    )
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw endpointError('not-a-url', `endpoint is not a valid URL: ${trimmed.slice(0, 80)}`)
  }
  const loopback = isLoopbackHostname(parsed.hostname)
  if (loopback && allowLoopback) return parsed
  if (parsed.protocol !== 'https:') {
    throw endpointError(
      'insecure-scheme',
      `endpoint must be https for an off-box host, got ${parsed.protocol}//${parsed.hostname}`,
    )
  }
  return parsed
}
