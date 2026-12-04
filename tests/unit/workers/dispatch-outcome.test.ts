import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ALREADY_RUNNING_TYPE,
  classifyDispatchResponse,
} from '../../../scripts/lib/dispatch-outcome.mjs'

const root = resolve(__dirname, '../../..')

function declaredDispatcherType(): string {
  const src = readFileSync(resolve(root, 'server/workers/dispatch.ts'), 'utf8')
  const m = src.match(/statusCode:\s*409[\s\S]{0,400}?type:\s*'([^']+)'/)
  expect(m, 'dispatch.ts must declare a ProblemDetails type on its 409').not.toBeNull()
  return m![1]
}

function alreadyRunningBody(type: string = declaredDispatcherType()): string {
  return JSON.stringify({
    statusCode: 409,
    statusMessage: 'Conflict',
    data: {
      type,
      title: 'Worker already running',
      status: 409,
      detail: `Worker 'azure-monitor-read' is already being dispatched; this dispatch is a no-op.`,
    },
  })
}

describe('classifyDispatchResponse', () => {
  it('succeeds on a normal run', () => {
    expect(classifyDispatchResponse(200, '{"ok":true}')).toEqual({ exitCode: 0, skipped: false })
  })

  it('treats the single-flight 409 as a SKIPPED tick, not a failure', () => {
    expect(classifyDispatchResponse(409, alreadyRunningBody())).toEqual({
      exitCode: 0,
      skipped: true,
    })
  })

  it.each([
    ['server error', 500, '{"statusCode":500}'],
    ['bad gateway', 502, ''],
    ['auth failure', 401, '{"statusCode":401,"statusMessage":"Unauthorized"}'],
    ['front-door rejection', 403, 'Forbidden'],
    ['worker not found', 404, '{"statusCode":404}'],
  ])('still fails on a %s', (_label, status, body) => {
    expect(classifyDispatchResponse(status, body)).toEqual({ exitCode: 1, skipped: false })
  })

  it('fails on a 409 that is NOT the single-flight lock', () => {
    const other = JSON.stringify({
      data: { type: 'https://tokenscope.example.com/errors/worker-disabled', status: 409 },
    })
    expect(classifyDispatchResponse(409, other)).toEqual({ exitCode: 1, skipped: false })
  })

  it.each([
    ['empty', ''],
    ['not JSON', '<html>409</html>'],
    ['JSON without a type', '{"statusCode":409}'],
  ])('fails closed on a 409 whose body is %s', (_label, body) => {
    expect(classifyDispatchResponse(409, body)).toEqual({ exitCode: 1, skipped: false })
  })

  it('reads the type when the body is not wrapped in data', () => {
    const flat = JSON.stringify({ type: `https://example.test/errors/${ALREADY_RUNNING_TYPE}` })
    expect(classifyDispatchResponse(409, flat)).toEqual({ exitCode: 0, skipped: true })
  })

  it('matches the type suffix, so the publish host rewrite cannot break it', () => {
    const neutral = JSON.stringify({ data: { type: `https://example.com/errors/${ALREADY_RUNNING_TYPE}` } })
    expect(classifyDispatchResponse(409, neutral).skipped).toBe(true)
  })

  it.each([
    ['a longer type that merely ends with the token', 'https://x.test/errors/not-worker-already-running'],
    ['a type that extends the token', 'https://x.test/errors/worker-already-running-v2'],
  ])('fails on %s', (_label, type) => {
    expect(classifyDispatchResponse(409, alreadyRunningBody(type))).toEqual({
      exitCode: 1,
      skipped: false,
    })
  })

  it('rejects a decoy token in a non-JSON body', () => {
    expect(classifyDispatchResponse(409, 'upstream said not-worker-already-running').skipped).toBe(false)
  })

  it('stays in lockstep with the type the dispatcher actually declares', () => {
    const declared = declaredDispatcherType()
    expect(declared.slice(declared.lastIndexOf('/') + 1)).toBe(ALREADY_RUNNING_TYPE)
    expect(classifyDispatchResponse(409, alreadyRunningBody(declared)).skipped).toBe(true)
  })
})
