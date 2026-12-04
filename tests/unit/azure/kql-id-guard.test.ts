// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  buildSessionUsageKql,
  buildSignalUsageKql,
  buildInstancePresenceKql,
} from '../../../server/azure/reader'

const GOOD = '9a1e0000-0000-4000-8000-000000000001'
const BAD = "x' or 1==1 //"

describe('KQL builders guard the interpolated instance id', () => {
  const builders: Array<[string, (id: string) => string]> = [
    ['buildSessionUsageKql', (id) => buildSessionUsageKql(id)],
    ['buildSignalUsageKql', (id) => buildSignalUsageKql(id)],
    ['buildInstancePresenceKql', (id) => buildInstancePresenceKql(id, 24)],
  ]
  for (const [name, build] of builders) {
    it(`${name} refuses a non-UUID id`, () => {
      expect(() => build(BAD)).toThrow(/UUID-shaped/)
    })
    it(`${name} accepts a UUID`, () => {
      expect(build(GOOD)).toContain(GOOD)
    })
  }
})
