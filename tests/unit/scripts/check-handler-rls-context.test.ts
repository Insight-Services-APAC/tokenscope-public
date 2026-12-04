// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { callsGetDbDirectly, ALLOWLIST } from '../../../scripts/check-handler-rls-context.mjs'

describe('callsGetDbDirectly — reaches the platform pool', () => {
  it.each([
    ['a plain call', "import { getDb } from '../db'\nconst rows = await getDb().execute(sql`SELECT 1`)"],
    ['an ALIASED import (the review case)', "import { getDb as rawDb } from '../../../db'\nawait rawDb().execute(sql`SELECT 1`)"],
    ['an optional call', "import { getDb } from '../db/index'\nawait getDb?.().execute(sql`SELECT 1`)"],
    ['a rebound reference', "import { getDb } from '../db'\nconst d = getDb\nawait d().execute(sql`SELECT 1`)"],
  ])('detects %s', (_name, source) => {
    expect(callsGetDbDirectly(source)).toBe(true)
  })

  it.each([
    ['a handler on the request lane', "import { withRequestRls } from '../db/request-rls'\nawait withRequestRls(event, async (tx) => tx.execute(sql`SELECT 1`))"],
    ['a handler on the worker lane', "import { getWorkerDb } from '../db/worker-db'\nconst db = await getWorkerDb()"],
    ['a handler on the machine lane', "import { withMachineRls } from '../db/machine-rls'\nawait withMachineRls(event, bearer, async (tx) => tx)"],
    ['prose that merely mentions the name', '// This handler deliberately does not call getDb — see the lane docs.'],
  ])('does not flag %s', (_name, source) => {
    expect(callsGetDbDirectly(source)).toBe(false)
  })
})

describe('ALLOWLIST', () => {
  it('every entry carries a reason — an allowlist without reasons is how this debt came back', () => {
    for (const [path, reason] of ALLOWLIST) {
      expect(typeof path, `${path} must be a path`).toBe('string')
      expect(String(reason).trim().length, `${path} has no reason`).toBeGreaterThan(20)
    }
  })

  it('is far below the 47 it started at, so a silent regrowth is visible in the diff', () => {
    expect(ALLOWLIST.size).toBeLessThanOrEqual(20)
  })
})
