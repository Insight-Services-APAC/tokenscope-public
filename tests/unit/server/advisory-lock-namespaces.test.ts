import { describe, it, expect } from 'vitest'
import { LOCK_NAMESPACE } from '../../../server/db/advisory-lock'

const BOOT_CLASSID = 100

describe('advisory lock namespaces are one total order', () => {
  const entries = Object.entries(LOCK_NAMESPACE)

  it('every concern has its own classid, so two concerns never share a lock space', () => {
    expect(new Set(entries.map(([, v]) => v)).size).toBe(entries.length)
  })

  it('classids stay below the boot steps reserved space', () => {
    for (const [, v] of entries) expect(v).toBeLessThan(BOOT_CLASSID)
  })
})
