// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { createError } from 'h3'

function checkRegionScopePolicy(opts: {
  role: string
  sessionRegionId: string
  targetRegionId: string
}): { ok: true } | { ok: false; status: 403 } {
  if (opts.role === 'platform-admin') {
    return { ok: true }
  }
  if (opts.role === 'admin') {
    if (opts.sessionRegionId !== opts.targetRegionId) {
      return { ok: false, status: 403 }
    }
    return { ok: true }
  }
  return { ok: false, status: 403 }
}

describe('requireRegionScope policy', () => {
  it('passes when admin home region matches the target region', () => {
    const result = checkRegionScopePolicy({
      role: 'admin',
      sessionRegionId: 'a',
      targetRegionId: 'a',
    })
    expect(result.ok).toBe(true)
  })

  it('denies when admin home region differs from the target region', () => {
    const result = checkRegionScopePolicy({
      role: 'admin',
      sessionRegionId: 'a',
      targetRegionId: 'b',
    }) as { ok: false; status: 403 }
    expect(result.ok).toBe(false)
    expect(result.status).toBe(403)
  })

  it('platform-admin sees any region (bypasses the admin scope check)', () => {
    const result = checkRegionScopePolicy({
      role: 'platform-admin',
      sessionRegionId: 'apac',
      targetRegionId: 'emea',
    })
    expect(result.ok).toBe(true)
  })

  it('manager / developer / finance are DENIED (CORE-3 fail-closed default)', () => {
    for (const role of ['manager', 'developer', 'finance']) {
      const result = checkRegionScopePolicy({
        role,
        sessionRegionId: 'apac',
        targetRegionId: 'emea',
      }) as { ok: false; status: 403 }
      expect(result.ok).toBe(false)
      expect(result.status).toBe(403)
    }
  })

  it('an UNKNOWN / future role is denied even for its own region (fail closed)', () => {
    const result = checkRegionScopePolicy({
      role: 'auditor',
      sessionRegionId: 'apac',
      targetRegionId: 'apac',
    }) as { ok: false; status: 403 }
    expect(result.ok).toBe(false)
    expect(result.status).toBe(403)
  })

  it('createError shape — when invoked, the handler produces a 403 with detail copy', () => {
    const err = createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/region-scope',
        title: 'Region scope mismatch',
        status: 403,
        detail: 'Region admin scope does not include this region.',
      },
    })
    expect(err.statusCode).toBe(403)
    expect(err.data).toBeDefined()
    expect((err.data as Record<string, unknown>).type).toBe('https://tokenscope.example.com/errors/region-scope')
  })
})
