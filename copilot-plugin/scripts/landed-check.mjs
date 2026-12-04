#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveStorePath, accessCachePath, readBoundAccessToken } from './device-store.mjs'
import { isMainModule } from './is-main.mjs'
import { assertSafeEndpoint } from './endpoint-guard.mjs'
import { realHome } from './real-home.mjs'

const TIMEOUT_MS = 4000

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export function stateDir() {
  return (process.env.TOKENSCOPE_STATE_DIR ?? '').trim() || join(realHome(), '.tokenscope')
}

export function healthUrlFromBearer(bearerEndpoint) {
  if (!bearerEndpoint || typeof bearerEndpoint !== 'string') return null
  const healthUrl = bearerEndpoint.replace(/\/bearer(\?.*)?$/, '/health')
  if (healthUrl === bearerEndpoint) return null
  try {
    assertSafeEndpoint(healthUrl, { allowLoopback: true })
  } catch {
    return null
  }
  return healthUrl
}

export async function refreshLanded({ dir } = {}) {
  const stateD = dir || stateDir()
  const config = readJson(resolveStorePath('copilot-cli', stateD))
  const instanceId = config?.instance_id
  const bearerEndpoint = config?.bearer_endpoint
  if (!instanceId || !bearerEndpoint) return { ok: false, reason: 'not-configured' }

  const healthUrl = healthUrlFromBearer(bearerEndpoint)
  if (!healthUrl) return { ok: false, reason: 'bad-endpoint' }

  const access = readJson(accessCachePath('copilot-cli', stateD))
  const token = readBoundAccessToken(access, bearerEndpoint)
  if (!token) return { ok: false, reason: 'no-token' }

  let res
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    res = await fetch(healthUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
      // why(security): never follow redirects; the scheme guard checked only this URL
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
  const silent = !!body?.silent
  const revoked = !!body?.revoked
  try {
    mkdirSync(stateD, { recursive: true })
    writeFileSync(
      join(stateD, 'last-landed.copilot-cli.json'),
      `${JSON.stringify({ instanceId, lastEmission, silent, revoked, checkedAt: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    )
  } catch {
    /* cache write is best-effort */
  }
  return { ok: true, lastEmission, silent, revoked }
}

if (isMainModule(import.meta.url)) {
  refreshLanded().then((r) => process.stdout.write(`${JSON.stringify(r)}\n`))
}
