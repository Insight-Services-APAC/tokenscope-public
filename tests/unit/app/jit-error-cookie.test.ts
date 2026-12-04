import { describe, it, expect } from 'vitest'
import { jitErrorFromSetCookie } from '../../../app/utils/jit-error-cookie'

const detail = 'Another account already holds this email address, so this record cannot be reactivated.'
const encoded = `auth-jit-error=${encodeURIComponent(detail)}; Max-Age=120; Path=/; SameSite=Lax`

describe('jitErrorFromSetCookie', () => {
  it('reads the refusal from the inner response, among other cookies', () => {
    const h = new Headers()
    h.append('set-cookie', 'nuxt-session=abc; Path=/; HttpOnly')
    h.append('set-cookie', encoded)
    expect(jitErrorFromSetCookie(h)).toBe(detail)
  })

  it('reads it when the headers only offer one joined set-cookie line', () => {
    const joined = { get: (n: string) => (n === 'set-cookie' ? `nuxt-session=abc; Path=/, ${encoded}` : null) }
    expect(jitErrorFromSetCookie(joined)).toBe(detail)
  })

  it('is null when there is no refusal, or the cookie is being cleared', () => {
    const none = new Headers()
    none.append('set-cookie', 'nuxt-session=abc; Path=/')
    expect(jitErrorFromSetCookie(none)).toBeNull()
    const cleared = new Headers()
    cleared.append('set-cookie', 'auth-jit-error=; Max-Age=0; Path=/')
    expect(jitErrorFromSetCookie(cleared)).toBeNull()
  })
})
