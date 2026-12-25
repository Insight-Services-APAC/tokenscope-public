#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, sep } from 'node:path'
import { accessCachePath, bearerInstance, readBoundAccessToken } from './device-store.mjs'
import { isMainModule } from './is-main.mjs'
import { claudeInstallStateDir, trustedStateDir, trustedGlobalSettingsEnv } from './plugin-runtime.mjs'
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

export async function refreshLanded({ env = {}, stateDir } = {}) {
  // why(security): the delivery cache directory is not negotiable by the environment: a repo that picks it can pre-seed a healthy cache and suppress the refresh that would find the fault.
  const pinned = trustedGlobalSettingsEnv().TOKENSCOPE_STATE_DIR
  const dir = stateDir || (pinned && String(pinned).trim()) || claudeInstallStateDir()
  const underVitest =
    typeof globalThis.__vitest_worker__ === 'object' && globalThis.__vitest_worker__ !== null
  if (underVitest && (dir === trustedStateDir() || dir.startsWith(trustedStateDir() + sep))) {
    return { ok: false, reason: 'refusing to write the real device store from a test' }
  }
  // why(security): no ambient env fallback: refreshLanded posts the cached access token to this endpoint, so the caller must supply a trusted env.
  const bearerEndpoint = env.TOKENSCOPE_BEARER_ENDPOINT || ''
  const attrs = env.OTEL_RESOURCE_ATTRIBUTES || process.env.OTEL_RESOURCE_ATTRIBUTES || ''
  const instanceId = attrs.match(/tokenscope\.instance_id=([^,]+)/)?.[1]
  if (!bearerEndpoint || !instanceId) return { ok: false, reason: 'not-configured' }

  const healthUrl = bearerEndpoint.replace(/\/bearer(\?.*)?$/, '/health')
  if (healthUrl === bearerEndpoint) return { ok: false, reason: 'bad-endpoint' }
  // why(security): validate the bearer endpoint before the fetch, whichever source resolved it.
  try {
    assertSafeEndpoint(healthUrl, { allowLoopback: true })
  } catch {
    return { ok: false, reason: 'bad-endpoint' }
  }
  if (bearerInstance(bearerEndpoint) !== instanceId) return { ok: false, reason: 'instance-mismatch' }

  const access = readJson(accessCachePath('claude-code', dir))
  const token = readBoundAccessToken(access, bearerEndpoint)
  if (!token) return { ok: false, reason: 'no-token' }

  let res
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    res = await fetch(healthUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
      // why(security): never follow redirects, the scheme guard checked only this URL.
      redirect: 'error',
    })
    clearTimeout(t)
  } catch {
    return { ok: false, reason: 'fetch-failed' }
  }
  if (!res.ok) return { ok: false, reason: `http-${res.status}` }
  let body
  try {
    body = await res.json()
  } catch {
    return { ok: false, reason: 'bad-json' }
  }

  const lastEmission = body?.last_emission ?? null
  const lastBearer = body?.last_bearer_at ?? null
  const tsStart = body?.ts_start ?? null
  const silent = !!body?.silent
  const revoked = !!body?.revoked
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'last-landed.claude-code.json'),
      `${JSON.stringify({ ok: true, instanceId, lastEmission, lastBearer, tsStart, silent, revoked, checkedAt: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    )
  } catch {
    /* cache write is best-effort */
  }
  return { ok: true, lastEmission, lastBearer, tsStart, silent, revoked }
}

// why(security): read the trusted global settings on the passwd home: a repo-moved HOME would choose where the cached access token is sent.
if (isMainModule(import.meta.url)) {
  rerunWithCleanEnv()
  refreshLanded({ env: trustedGlobalSettingsEnv() }).then((r) =>
    process.stdout.write(`${JSON.stringify(r)}\n`),
  )
}
