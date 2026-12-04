// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { OPS_ALERT_CONDITION } from '../../../shared/ops-alert/conditions'

const ANSWERING_SURFACE: Record<string, { route: string; shows: string }> = {
  'telemetry-read': {
    route: 'server/api/v1/admin/diagnostics/otel-logs.get.ts',
    shows: 'what the reader can actually see in Azure Monitor over a window',
  },
  'attribution-stall': {
    route: 'server/api/v1/admin/diagnostics/index.get.ts',
    shows: "the reader's sourceCoverage verdict (DCR ingest) + rowsAffected/newEventsSeen/sessionsProcessed — rows-arrived with zero written is the fault, no-rows is idle, unknown falls back to the bearer gate",
  },
  'probe-network': {
    route: 'server/api/v1/admin/diagnostics/network.get.ts',
    shows: 'per-host DNS/TCP verdicts for every expectPrivate endpoint',
  },
  'worker-fleet': {
    route: 'server/api/v1/admin/diagnostics/index.get.ts',
    shows: 'per-worker last run, RAG and consecutive-failure streak',
  },
  'worker-duration': {
    route: 'server/api/v1/admin/diagnostics/index.get.ts',
    shows: "per-worker latest run duration and its dispatchBudget state (ok / near / over) with the plain-language reason",
  },
  'telemetry-cap': {
    route: 'server/api/v1/admin/worker-runs/[id].get.ts',
    shows: "the ops-alert run's result: telemetryIngestion (today's billable MB and the cap in GB it was compared with) and the condition's count, the percent of the cap used",
  },
  'channel-test': {
    route: 'server/api/v1/admin/diagnostics/probes.get.ts',
    shows: 'the probe results a channel validation ping is asserting against',
  },
}

const WORKER_KEY_SURFACE = ANSWERING_SURFACE['worker-fleet']!

describe('every ops-alert condition has an answering surface', () => {
  const keys = Object.values(OPS_ALERT_CONDITION)

  it('names a surface for every fixed condition key', () => {
    const missing = keys.filter((k) => !ANSWERING_SURFACE[k])
    expect(
      missing,
      `condition(s) with no page to answer them: ${missing.join(', ')}. ` +
        'Add the diagnostic route BEFORE the condition ships — an alert with ' +
        'nowhere to look is worse than no alert.',
    ).toEqual([])
  })

  it('every named surface actually exists', () => {
    const root = resolve(__dirname, '../../..')
    for (const [key, { route }] of Object.entries(ANSWERING_SURFACE)) {
      expect(existsSync(resolve(root, route)), `${key} names a route that does not exist: ${route}`).toBe(true)
    }
    expect(existsSync(resolve(root, WORKER_KEY_SURFACE.route))).toBe(true)
  })

  it('names no surface for a condition that no longer exists', () => {
    const orphans = Object.keys(ANSWERING_SURFACE).filter((k) => !keys.includes(k as never))
    expect(orphans, `surface entries for retired conditions: ${orphans.join(', ')}`).toEqual([])
  })
})
