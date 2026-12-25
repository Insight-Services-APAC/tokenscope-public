import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')
const LEDGER_READ = /(FROM|JOIN)\s+attribution_record\b/i

const KNOWN_LEDGER_READERS = new Set([
  'server/admin/overview.ts',
  'server/api/v1/admin/diagnostics/costing.get.ts',
  'server/api/v1/admin/diagnostics/index.get.ts',
  'server/api/v1/admin/diagnostics/instance-telemetry.get.ts',
  'server/api/v1/admin/projects.get.ts',
  'server/api/v1/admin/projects/[id].delete.ts',
  'server/api/v1/admin/regions/[id].delete.ts',
  'server/api/v1/admin/usage-flags.get.ts',
  'server/api/v1/instances/[instanceId]/health.get.ts',
  'server/api/v1/me/over-emission.get.ts',
  'server/api/v1/me/provisional-instances.get.ts',
  'server/api/v1/me/sessions/[sid]/index.get.ts',
  'server/db/conversation-key.ts',
  'server/governance/rehome-spend.ts',
  'server/identity/personal-removal.ts',
  'server/mcp/reclassify.ts',
  'server/projects/close-out.ts',
  'server/projects/getting-started-load.ts',
  'server/reconciliation/engine.ts',
  'server/usage/ab-decomposition.ts',
  'server/usage/allowance-ask.ts',
  'server/usage/budget-spend-lines.ts',
  'server/usage/activity-detail.ts',
  'server/usage/activity-list.ts',
  'server/usage/archive-guard.ts',
  'server/usage/breakdowns.ts',
  'server/usage/copilot-fresh-input.ts',
  'server/usage/corroborated-otel.ts',
  'server/usage/counts-towards.ts',
  'server/usage/instance-import.ts',
  'server/usage/over-emission-detection.ts',
  'server/usage/over-emission-resolve.ts',
  'server/usage/my-session-changes.ts',
  'server/usage/own-choice.ts',
  'server/usage/project-detail.ts',
  'server/usage/session-rows.ts',
  'server/usage/source-writes.ts',
  'server/usage/spend/my-sessions.ts',
  'server/usage/untagged-worklist.ts',
  'server/utils/activity-vocabulary.ts',
  'server/utils/instance-projection.ts',
  'server/utils/me-queries.ts',
  'server/utils/stale-dismissals.ts',
  'server/utils/tag-session.ts',
  'server/utils/worklist-bulk.ts',
  'server/work/relabel.ts',
  'server/workers/aggregate-rollup.ts',
  'server/workers/archive-ledger.ts',
  'server/workers/archive-provider-lane.ts',
  'server/workers/attribution-gap.ts',
  'server/workers/azure-monitor-reader.ts',
  'server/workers/heartbeat-coverage.ts',
  'server/workers/mitigation-query.ts',
  'server/workers/privileged-identity-cleanup.ts',
  'server/workers/reconciliation-gap.ts',
  'server/workers/reconciliation.ts',
  'server/workers/session-gc.ts',
  'server/workers/usage-rollup.ts',
])

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts') && !p.endsWith('.gen.ts')) out.push(p)
  }
  return out
}

describe('#678 session-ledger readers ratchet', () => {
  const readers = walk(join(ROOT, 'server'))
    .filter((p) => LEDGER_READ.test(readFileSync(p, 'utf8')))
    .map((p) => relative(ROOT, p).split('\\').join('/'))
    .sort()

  it('no new file sums the session ledger directly', () => {
    expect(readers.filter((f) => !KNOWN_LEDGER_READERS.has(f))).toEqual([])
  })

  it('the known list has no stale entries', () => {
    expect([...KNOWN_LEDGER_READERS].filter((f) => !readers.includes(f))).toEqual([])
  })
})
