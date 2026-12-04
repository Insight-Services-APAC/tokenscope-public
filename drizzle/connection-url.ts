const CONNECTION_URL_SCHEME = /^postgres(?:ql)?:\/\//i
const BRACKETED_HOST = /^\[[0-9A-Fa-f:.]+\](?::([^:]*))?$/
const PLAIN_HOST = /^[^:[\]]+(?::([^:]*))?$/

export const BAD_SCHEME = 'it does not start with postgres:// or postgresql://'
export const BAD_PORT = 'a port in it is not a number between 1 and 65535'
export const BAD_HOST = 'a host in it is not host[:port]'

function portOk(port: string | undefined): boolean {
  if (port === undefined || port === '') return true
  const n = /^\d+$/.test(port) ? Number(port) : NaN
  return n >= 1 && n <= 65535
}

function hostProblem(host: string): string | null {
  const match = BRACKETED_HOST.exec(host) ?? PLAIN_HOST.exec(host)
  if (!match) return BAD_HOST
  return portOk(match[1]) ? null : BAD_PORT
}

function queryHosts(rest: string): string | null {
  const q = rest.indexOf('?')
  if (q === -1) return null
  const query = rest.slice(q + 1).split('#', 1)[0]!
  for (const pair of query.split('&')) {
    const [key, value = ''] = pair.split('=', 2)
    if (key === 'host') return value
  }
  return null
}

// why(security): the messages never quote the URL, so a mistyped one cannot print its password.
export function malformedConnectionUrl(value: string): string | null {
  if (!CONNECTION_URL_SCHEME.test(value)) return BAD_SCHEME
  const rest = value.replace(CONNECTION_URL_SCHEME, '')
  const authority = rest.split(/[/?#]/, 1)[0]!
  const fromQuery = queryHosts(rest)
  let hosts = authority.slice(authority.lastIndexOf('@') + 1)
  if (fromQuery !== null) {
    try {
      hosts = decodeURIComponent(fromQuery)
    } catch {
      return BAD_HOST
    }
  }
  for (const host of hosts.split(',')) {
    if (host === '' || host.startsWith('/')) continue
    const problem = hostProblem(host)
    if (problem) return problem
  }
  return null
}
