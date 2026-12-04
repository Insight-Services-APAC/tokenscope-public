import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { WORKERS } from '../../../server/workers/registry'
import { UNSCHEDULED_WORKERS } from '../../../shared/workers/unscheduled'

const bicep = readFileSync(resolve(process.cwd(), 'infra/modules/worker-jobs.bicep'), 'utf8')

function scheduledWorkerNames(): string[] {
  const arrayBlock = /var workers = \[([\s\S]*?)\n\]/.exec(bicep)
  expect(arrayBlock, 'could not find the `var workers = [...]` array in worker-jobs.bicep').toBeTruthy()
  return [...arrayBlock![1]!.matchAll(/\{\s*name:\s*'([^']+)'/g)].map((m) => m[1]!)
}

function derivedJobNames(): Array<{ worker: string; jobName: string }> {
  const arrayBlock = /var workers = \[([\s\S]*?)\n\]/.exec(bicep)!
  const out: Array<{ worker: string; jobName: string }> = []
  for (const m of arrayBlock[1]!.matchAll(/\{\s*name:\s*'([^']+)'[^}]*\}/g)) {
    const entry = m[0]
    const override = /jobName:\s*'([^']+)'/.exec(entry)
    out.push({ worker: m[1]!, jobName: `caj-ts-${override ? override[1]! : m[1]!}` })
  }
  return out
}

function scheduledCrons(): Map<string, string> {
  const arrayBlock = /var workers = \[([\s\S]*?)\n\]/.exec(bicep)!
  const out = new Map<string, string>()
  for (const m of arrayBlock[1]!.matchAll(/\{\s*name:\s*'([^']+)',\s*cron:\s*'([^']+)'[^}]*\}/g)) {
    out.set(m[1]!, m[2]!)
  }
  return out
}

const KNOWN_UNSCHEDULED = UNSCHEDULED_WORKERS

describe('worker schedule lockstep (registry ↔ worker-jobs.bicep)', () => {
  it('EVERY registered worker has a Container Apps cron entry (or is a KNOWN gap)', () => {
    const scheduled = new Set(scheduledWorkerNames())
    const unscheduled = WORKERS.map((w) => w.name).filter((n) => !scheduled.has(n) && !(n in KNOWN_UNSCHEDULED))
    expect(
      unscheduled,
      `these workers are registered but have NO cron in infra/modules/worker-jobs.bicep, so they will NEVER run and will fail silently: ${unscheduled.join(', ')}`,
    ).toEqual([])
  })

  it('the known-gap list only ever SHRINKS (a scheduled worker must be removed from it)', () => {
    const scheduled = new Set(scheduledWorkerNames())
    const staleEntries = Object.keys(KNOWN_UNSCHEDULED).filter((n) => scheduled.has(n))
    expect(
      staleEntries,
      `these are now scheduled — delete them from KNOWN_UNSCHEDULED: ${staleEntries.join(', ')}`,
    ).toEqual([])
  })

  it('every known-gap entry still refers to a real registered worker', () => {
    const registered = new Set(WORKERS.map((w) => w.name))
    const ghosts = Object.keys(KNOWN_UNSCHEDULED).filter((n) => !registered.has(n))
    expect(ghosts, `KNOWN_UNSCHEDULED references workers that no longer exist: ${ghosts.join(', ')}`).toEqual([])
  })

  it('every scheduled job corresponds to a real registered worker', () => {
    const registered = new Set(WORKERS.map((w) => w.name))
    const orphaned = scheduledWorkerNames().filter((n) => !registered.has(n))
    expect(orphaned, `these bicep jobs reference workers that are not registered: ${orphaned.join(', ')}`).toEqual([])
  })

  it('every derived ACA job name fits Azure\'s 32-char limit', () => {
    for (const { worker, jobName } of derivedJobNames()) {
      expect(jobName.length, `${worker} derives ACA job name "${jobName}" (${jobName.length} chars) — Azure caps at 32; add a jobName override`).toBeLessThanOrEqual(32)
    }
  })

  it('every ACA job name is a valid Azure resource name (lowercase alnum + hyphens)', () => {
    for (const { worker, jobName } of derivedJobNames()) {
      expect(jobName, `${worker} derives an invalid ACA job name "${jobName}"`).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/)
    }
  })

  it('every cron expression is well-formed (5 fields)', () => {
    for (const [name, cron] of scheduledCrons()) {
      expect(cron.trim().split(/\s+/), `${name} has a malformed cron: "${cron}"`).toHaveLength(5)
    }
  })

  it('the registry cron EQUALS the deployed cron for every scheduled worker', () => {
    const deployed = scheduledCrons()
    const drift = WORKERS.filter((w) => deployed.has(w.name))
      .map((w) => ({ name: w.name, registry: w.recommendedCron, bicep: deployed.get(w.name)! }))
      .filter((d) => d.registry !== d.bicep)
    expect(
      drift,
      `registry recommendedCron disagrees with the deployed cron in worker-jobs.bicep — the admin card would show a schedule that is not in force: ${drift
        .map((d) => `${d.name} (registry '${d.registry}' vs bicep '${d.bicep}')`)
        .join(', ')}`,
    ).toEqual([])
  })

  it('no UNSCHEDULED worker is presented with a schedule', () => {
    const deployed = scheduledCrons()
    const contradictions = Object.keys(UNSCHEDULED_WORKERS).filter((n) => deployed.has(n))
    expect(
      contradictions,
      `these are marked unscheduled but DO have a cron job: ${contradictions.join(', ')}`,
    ).toEqual([])
  })

  it('the detector for the silent-attribution outage class is scheduled', () => {
    expect(scheduledWorkerNames()).toContain('attribution-gap')
  })
})
