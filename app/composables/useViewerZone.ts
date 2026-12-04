import { onMounted, ref } from 'vue'
import { useCookie, useState } from '#imports'

export const VIEWER_ZONE_COOKIE = 'ts_tz'

const COOKIE_MAX_AGE_S = 365 * 86_400

// why(security): the zone cookie is untrusted input; only short IANA-shaped names reach Intl
export function validZone(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(value)) return null
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone ? value : null
  } catch {
    return null
  }
}

export function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return ''
  }
}

function writeZoneCookie(zone: string): void {
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${VIEWER_ZONE_COOKIE}=${encodeURIComponent(zone)}; Path=/; Max-Age=${COOKIE_MAX_AGE_S}; SameSite=Lax${secure}`
}

const ZONE_UNREADABLE = Symbol('zone-unreadable')

function browserZone(): string | typeof ZONE_UNREADABLE {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || ZONE_UNREADABLE
  } catch {
    return ZONE_UNREADABLE
  }
}

export function useViewerZone() {
  const initial = useState<string | null>('viewer-zone-initial', () =>
    validZone(useCookie<string | null>(VIEWER_ZONE_COOKIE, { decode: safeDecode }).value),
  )
  const start = validZone(initial.value)
  const timeZone = ref(start ?? 'UTC')
  const isLocal = ref(start != null)
  onMounted(() => {
    const z = browserZone()
    if (z === ZONE_UNREADABLE) return
    timeZone.value = z
    isLocal.value = true
    if (z !== initial.value) writeZoneCookie(z)
  })
  return { timeZone, isLocal }
}
