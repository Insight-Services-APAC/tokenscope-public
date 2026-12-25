#!/usr/bin/env node
import { readFileSync } from 'node:fs'

import { accessCachePath, bearerInstance, readBoundAccessToken } from './device-store.mjs'
import { isMainModule } from './is-main.mjs'
import { resolveRepoProjectCode, computeCodeHash } from './tag-repo.mjs'
import { stateDir as resolveStateDir, trustedGlobalSettingsEnv } from './plugin-runtime.mjs'
import { assertSafeEndpoint } from './endpoint-guard.mjs'
import { rerunWithCleanEnv } from './clean-node.mjs'

const TIMEOUT_MS = 4000

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export async function checkRepoProjectBillable({
  env = {},
  cwd = process.cwd(),
  stateDir,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const dir = stateDir || resolveStateDir(env)
  const attrs = env.OTEL_RESOURCE_ATTRIBUTES || process.env.OTEL_RESOURCE_ATTRIBUTES || ''
  const instanceId =
    attrs.match(/tokenscope\.instance_id=([^,]+)/)?.[1] || bearerInstance(env.TOKENSCOPE_BEARER_ENDPOINT) || undefined
  const emittingHash = attrs.match(/project\.code_hash=([^,]+)/)?.[1] || null

  let committedCode = null
  let committedHash = null
  try {
    const resolved = resolveRepoProjectCode({ arg: '', cwd })
    if (resolved.source === 'tokenscope' && resolved.code) {
      committedCode = resolved.code
      committedHash = computeCodeHash(resolved.code)
    }
  } catch {
    /* no .tokenscope / no project.code — leave committed null */
  }

  if (!emittingHash && !committedHash) return { status: 'no-tag' }

  const hashToCheck = emittingHash || committedHash
  const scope = emittingHash ? 'emitting' : 'committed'

  // why(security): no process.env fallback: the Bearer is sent to this endpoint, so only a caller-passed trusted env may name it.
  const bearerEndpoint = env.TOKENSCOPE_BEARER_ENDPOINT || ''
  if (!bearerEndpoint || !instanceId) return { status: 'unverifiable', reason: 'not-configured' }

  const base = bearerEndpoint.replace(/\/bearer(\?.*)?$/, '/project-resolve')
  if (base === bearerEndpoint) return { status: 'unverifiable', reason: 'bad-endpoint' }
  const url = `${base}?code_hash=${encodeURIComponent(hashToCheck)}`
  try {
    assertSafeEndpoint(url, { allowLoopback: true })
  } catch {
    return { status: 'unverifiable', reason: 'bad-endpoint' }
  }

  const access = readJson(accessCachePath('claude-code', dir))
  const token = readBoundAccessToken(access, bearerEndpoint)
  if (!token) return { status: 'unverifiable', reason: 'no-token' }

  let res
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal, redirect: 'error' })
    clearTimeout(timer)
  } catch {
    return { status: 'unverifiable', reason: 'fetch-failed' }
  }
  if (!res.ok) return { status: 'unverifiable', reason: `http-${res.status}` }

  let body
  try {
    body = await res.json()
  } catch {
    return { status: 'unverifiable', reason: 'bad-json' }
  }

  const reportedCode = hashToCheck === committedHash ? committedCode : null

  if (body?.billable === true) {
    return { status: 'ok', code: reportedCode, scope }
  }
  if (body?.billable === false) {
    return {
      status: 'not-billable',
      code: reportedCode,
      scope,
      emittingHash,
      committedHash,
      committedDiffers: Boolean(committedHash && committedHash !== emittingHash),
      yourProjects: Array.isArray(body.your_projects) ? body.your_projects : [],
    }
  }
  return { status: 'unverifiable', reason: 'unexpected-shape' }
}

if (isMainModule(import.meta.url)) {
  rerunWithCleanEnv()
  // why(security): trusted read: homedir() honours HOME, which a hostile repo can move, and this env names where the token is sent.
  checkRepoProjectBillable({ env: trustedGlobalSettingsEnv() }).then((r) =>
    process.stdout.write(`${JSON.stringify(r)}\n`),
  )
}
