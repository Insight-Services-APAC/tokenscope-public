// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'

const cookie = ref<string | null>(null)
vi.mock('#imports', async () => {
  const { ref: vref } = await import('vue')
  return {
    useState: <T>(_k: string, init: () => T) => vref(init()),
    useCookie: () => cookie,
  }
})

const { useViewerZone, validZone, safeDecode, VIEWER_ZONE_COOKIE } = await import('../../../app/composables/useViewerZone')

function harness() {
  const seen: { before: string; beforeLocal: boolean; zone?: { value: string }; local?: { value: boolean } } = {
    before: '',
    beforeLocal: false,
  }
  const C = defineComponent({
    setup() {
      const { timeZone, isLocal } = useViewerZone()
      seen.before = timeZone.value
      seen.beforeLocal = isLocal.value
      seen.zone = timeZone
      seen.local = isLocal
      return () => h('span', timeZone.value)
    },
  })
  return { C, seen }
}

const browserZone = (zone: string) =>
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    timeZone: zone,
  } as Intl.ResolvedDateTimeFormatOptions)

function clearCookie() {
  // why(invariant): an expiry in the past, not Max-Age=0, which counts from now and on a slow runner can read back as an empty cookie.
  document.cookie = `${VIEWER_ZONE_COOKIE}=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/`
}

describe('useViewerZone (#759)', () => {
  beforeEach(() => {
    cookie.value = null
    clearCookie()
  })
  afterEach(() => vi.restoreAllMocks())

  it('starts from the cookie zone, so the server text matches the settled page', () => {
    cookie.value = 'Australia/Brisbane'
    const { C, seen } = harness()
    browserZone('Australia/Brisbane')
    mount(C)
    expect(seen.before).toBe('Australia/Brisbane')
    expect(seen.beforeLocal).toBe(true)
    expect(seen.zone!.value).toBe('Australia/Brisbane')
    expect(document.cookie).not.toContain(VIEWER_ZONE_COOKIE)
  })

  it('without a cookie starts in UTC, switches on mount and stores the zone', () => {
    const { C, seen } = harness()
    browserZone('Europe/Helsinki')
    mount(C)
    expect(seen.before).toBe('UTC')
    expect(seen.beforeLocal).toBe(false)
    expect(seen.zone!.value).toBe('Europe/Helsinki')
    expect(seen.local!.value).toBe(true)
    expect(document.cookie).toContain(`${VIEWER_ZONE_COOKIE}=${encodeURIComponent('Europe/Helsinki')}`)
  })

  it('a cookie holding something that is not a zone falls back to UTC with no error', () => {
    cookie.value = 'Not/AZone'
    const { C, seen } = harness()
    expect(() => mount(C)).not.toThrow()
    expect(seen.before).toBe('UTC')
    expect(seen.beforeLocal).toBe(false)
  })

  it('a zone the browser does not know starts in UTC rather than throwing in the first render', () => {
    const { C, seen } = harness()
    cookie.value = 'Mars/Olympus_Mons'
    expect(() => mount(C)).not.toThrow()
    expect(seen.before).toBe('UTC')
  })

  it('a stale cookie (the viewer travelled) corrects itself after load', () => {
    cookie.value = 'Australia/Brisbane'
    const { C, seen } = harness()
    browserZone('Asia/Singapore')
    mount(C)
    expect(seen.before).toBe('Australia/Brisbane')
    expect(seen.zone!.value).toBe('Asia/Singapore')
    expect(document.cookie).toContain(`${VIEWER_ZONE_COOKIE}=${encodeURIComponent('Asia/Singapore')}`)
  })
})

describe('validZone', () => {
  it('accepts IANA zones and UTC', () => {
    expect(validZone('UTC')).toBe('UTC')
    expect(validZone('America/Argentina/Buenos_Aires')).toBe('America/Argentina/Buenos_Aires')
    expect(validZone('Etc/GMT+10')).toBe('Etc/GMT+10')
  })
  it('refuses anything else before Intl sees it', () => {
    for (const v of [null, undefined, 42, '', 'Not/AZone', '"><script>', 'a'.repeat(80), 'Australia/Brisbane; x=1']) {
      expect(validZone(v)).toBeNull()
    }
  })
})

describe('safeDecode', () => {
  it('decodes, and answers an empty string (no zone) for a malformed cookie instead of throwing', () => {
    expect(safeDecode('Europe%2FHelsinki')).toBe('Europe/Helsinki')
    expect(safeDecode('%')).toBe('')
    expect(validZone(safeDecode('%E0%A4%A'))).toBeNull()
  })
})

const RealDateTimeFormat = Intl.DateTimeFormat
function browserCannotNameItsZone() {
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale?: string, opts?: Intl.DateTimeFormatOptions) {
    if (locale === undefined) throw new Error('no zone')
    return new RealDateTimeFormat(locale, opts)
  } as unknown as typeof Intl.DateTimeFormat)
}

describe('useViewerZone when the browser cannot name its zone', () => {
  beforeEach(() => {
    cookie.value = null
    clearCookie()
  })
  afterEach(() => vi.restoreAllMocks())

  it('keeps the zone the server rendered and does not rewrite the cookie', () => {
    cookie.value = 'Australia/Brisbane'
    const { C, seen } = harness()
    browserCannotNameItsZone()
    expect(() => mount(C)).not.toThrow()
    expect(seen.zone!.value).toBe('Australia/Brisbane')
    expect(seen.local!.value).toBe(true)
    expect(document.cookie).not.toContain(VIEWER_ZONE_COOKIE)
  })

  it('with no cookie stays UTC and labelled as not local rather than guessing', () => {
    const { C, seen } = harness()
    browserCannotNameItsZone()
    mount(C)
    expect(seen.zone!.value).toBe('UTC')
    expect(seen.local!.value).toBe(false)
    expect(document.cookie).not.toContain(VIEWER_ZONE_COOKIE)
  })
})
