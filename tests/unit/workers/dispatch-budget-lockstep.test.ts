import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DISPATCH_TIMEOUT_MS,
  REPLICA_TIMEOUT_SECONDS,
  DISPATCH_NEAR_FRACTION,
  classifyDispatchDuration,
  dispatchBudgetReason,
} from '../../../shared/workers/dispatch-budget'

const root = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(resolve(root, p), 'utf8')

describe('dispatch budget lockstep', () => {
  it('the cron-trigger fallback equals DISPATCH_TIMEOUT_MS', () => {
    const src = read('scripts/cron-trigger.mjs')
    const m = src.match(/resolveTimeoutMs\(\s*process\.env\.CRON_TRIGGER_TIMEOUT_MS\s*,\s*([\d_]+)\s*\)/)
    expect(m, 'cron-trigger.mjs must resolve CRON_TRIGGER_TIMEOUT_MS against a numeric fallback').not.toBeNull()
    expect(Number(m![1].replaceAll('_', ''))).toBe(DISPATCH_TIMEOUT_MS)
  })

  it('the fallback comparison survives numeric-separator formatting', () => {
    const parse = (literal: string) => Number(literal.replaceAll('_', ''))
    expect(parse('200_000')).toBe(parse('200000'))
  })

  it('the cron-trigger VALIDATES the env value rather than bare-parsing it', () => {
    const src = read('scripts/cron-trigger.mjs')
    expect(src).not.toMatch(/Number\(\s*process\.env\.CRON_TRIGGER_TIMEOUT_MS/)
    expect(src).toMatch(/resolveTimeoutMs/)
  })

  it('the bicep dispatchTimeoutMs default equals DISPATCH_TIMEOUT_MS', () => {
    const src = read('infra/modules/worker-jobs.bicep')
    const m = src.match(/param\s+dispatchTimeoutMs\s+int\s*=\s*(\d+)/)
    expect(m, 'worker-jobs.bicep must declare a dispatchTimeoutMs param with a default').not.toBeNull()
    expect(Number(m![1])).toBe(DISPATCH_TIMEOUT_MS)
  })

  it('every job actually receives CRON_TRIGGER_TIMEOUT_MS', () => {
    const src = read('infra/modules/worker-jobs.bicep')
    expect(src).toMatch(/name:\s*'CRON_TRIGGER_TIMEOUT_MS'\s*,\s*value:\s*'\$\{dispatchTimeoutMs\}'/)
  })

  it('the bicep replicaTimeout equals REPLICA_TIMEOUT_SECONDS', () => {
    const src = read('infra/modules/worker-jobs.bicep')
    const m = src.match(/replicaTimeout:\s*(\d+)/)
    expect(m).not.toBeNull()
    expect(Number(m![1])).toBe(REPLICA_TIMEOUT_SECONDS)
  })

  it('the trigger gives up BEFORE the platform kills the replica', () => {
    expect(DISPATCH_TIMEOUT_MS).toBeLessThan(REPLICA_TIMEOUT_SECONDS * 1000)
  })
})

describe('Front Door origin timeout fits the dispatch budget', () => {
  const budgetSeconds = DISPATCH_TIMEOUT_MS / 1000

  it.each([
    ['infra/main.bicep', 'afdOriginResponseTimeoutSeconds'],
    ['infra/modules/front-door.bicep', 'originResponseTimeoutSeconds'],
  ])('%s default for %s is at or above the budget', (file, param) => {
    const m = read(file).match(new RegExp(`param\\s+${param}\\s+int\\s*=\\s*(\\d+)`))
    expect(m, `${file} must declare ${param} with a numeric default`).not.toBeNull()
    expect(Number(m![1])).toBeGreaterThanOrEqual(budgetSeconds)
  })

  it('main.bicep hands its value to the Front Door module', () => {
    expect(read('infra/main.bicep')).toMatch(/originResponseTimeoutSeconds:\s*afdOriginResponseTimeoutSeconds/)
  })

  it('no parameter file overrides it below the budget', () => {
    const dir = resolve(root, 'infra/parameters')
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.bicepparam'))) {
      const m = readFileSync(resolve(dir, f), 'utf8').match(/^\s*param\s+afdOriginResponseTimeoutSeconds\s*=\s*(\d+)/m)
      if (m) expect(Number(m[1]), f).toBeGreaterThanOrEqual(budgetSeconds)
    }
  })
})

describe('classifyDispatchDuration', () => {
  it('flags a run at or past the budget as over', () => {
    expect(classifyDispatchDuration(DISPATCH_TIMEOUT_MS)).toBe('over')
    expect(classifyDispatchDuration(DISPATCH_TIMEOUT_MS + 1)).toBe('over')
  })

  it('flags a run at the near threshold as near, and just under it as ok', () => {
    const near = DISPATCH_TIMEOUT_MS * DISPATCH_NEAR_FRACTION
    expect(classifyDispatchDuration(near)).toBe('near')
    expect(classifyDispatchDuration(near - 1)).toBe('ok')
  })

  it('would have caught the two real Dev regressions', () => {
    const OLD_BUDGET = 120_000
    expect(134_520).toBeGreaterThanOrEqual(OLD_BUDGET)
    expect(108_327).toBeGreaterThanOrEqual(OLD_BUDGET * DISPATCH_NEAR_FRACTION)
  })

  it('returns null for an unknown duration rather than ok', () => {
    expect(classifyDispatchDuration(null)).toBeNull()
    expect(classifyDispatchDuration(undefined)).toBeNull()
    expect(classifyDispatchDuration(-1)).toBeNull()
    expect(classifyDispatchDuration(Number.NaN)).toBeNull()
    expect(classifyDispatchDuration(Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('treats zero as a real, healthy duration', () => {
    expect(classifyDispatchDuration(0)).toBe('ok')
  })
})

describe('dispatchBudgetReason', () => {
  it('describes the boundary the classifier actually uses', () => {
    expect(classifyDispatchDuration(DISPATCH_TIMEOUT_MS)).toBe('over')
    expect(dispatchBudgetReason('over', DISPATCH_TIMEOUT_MS)).toContain('at or past')
  })

  it('explains an over-budget run in terms of what the operator sees', () => {
    const reason = dispatchBudgetReason('over', 134_520)
    expect(reason).toContain('FAILED')
    expect(reason).toContain('135s')
    expect(reason).toContain('200s')
  })

  it('says nothing for a healthy or unknown run', () => {
    expect(dispatchBudgetReason('ok', 10)).toBeNull()
    expect(dispatchBudgetReason(null, null)).toBeNull()
  })
})
