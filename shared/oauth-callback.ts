const LOOPBACK_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|::1)$/

function parse(url: string, base?: string): URL | null {
  try {
    return new URL(url, base)
  } catch {
    return null
  }
}

function isLoopbackHttp(parsed: URL): boolean {
  return parsed.protocol === 'http:' && LOOPBACK_HOST.test(parsed.hostname.replace(/^\[|\]$/g, ''))
}

export function isAllowedCallbackScheme(url: string, base?: string): boolean {
  const parsed = parse(url, base)
  return !!parsed && (parsed.protocol === 'https:' || isLoopbackHttp(parsed))
}

export function isLoopbackCallback(url: string, base?: string): boolean {
  const parsed = parse(url, base)
  return !!parsed && isLoopbackHttp(parsed)
}
