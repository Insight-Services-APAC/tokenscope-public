import { getHeader, getRequestIP, type H3Event } from 'h3'
import { consola } from 'consola'

const FRONT_DOOR_SOCKET_HEADER = 'x-azure-socketip'
const DEFAULT_TRUSTED_PROXY_HOPS = 1
const MAX_TRUSTED_PROXY_HOPS = 5

export function readTrustedProxyHops(raw: string | undefined = process.env.TRUSTED_PROXY_HOPS): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TRUSTED_PROXY_HOPS
  const n = Number(raw)
  if (Number.isInteger(n) && n >= 0 && n <= MAX_TRUSTED_PROXY_HOPS) return n
  consola.warn(`[client-address] TRUSTED_PROXY_HOPS must be an integer from 0 to ${MAX_TRUSTED_PROXY_HOPS}; using ${DEFAULT_TRUSTED_PROXY_HOPS}`)
  return DEFAULT_TRUSTED_PROXY_HOPS
}

const trustedProxyHops = readTrustedProxyHops()

export function addressFromForwardedFor(forwardedFor: string | undefined, hops: number): string | null {
  if (hops <= 0 || !forwardedFor) return null
  const entries = forwardedFor.split(',').map((e) => e.trim())
  if (entries.length < hops) return null
  return entries[entries.length - hops] || null
}

// why(security): behind Front Door only the address it overwrites is trusted; otherwise the entry TRUSTED_PROXY_HOPS from the right of X-Forwarded-For (each trusted proxy appends one, anything to its left is caller-supplied), else the socket peer.
export function clientAddress(event: H3Event, hops: number = trustedProxyHops): string | null {
  if (process.env.AZURE_FRONT_DOOR_ID) {
    const socketIp = getHeader(event, FRONT_DOOR_SOCKET_HEADER)?.trim()
    if (socketIp) return socketIp
  }
  const forwarded = addressFromForwardedFor(getHeader(event, 'x-forwarded-for'), hops)
  return forwarded ?? getRequestIP(event) ?? null
}
