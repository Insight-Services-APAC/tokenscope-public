import { readFileSync } from 'node:fs'
import { accessCachePath, bearerInstance, readBoundAccessToken } from './device-store.mjs'
import { claudeInstallStateDir } from './plugin-runtime.mjs'
import { assertSafeEndpoint } from './endpoint-guard.mjs'

const TIMEOUT_MS = 3000
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export function readHookInput({ stdin = process.stdin, timeoutMs = 1000 } = {}) {
  if (!stdin || stdin.isTTY) return Promise.resolve(null)
  return new Promise((resolve) => {
    let raw = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      stdin.removeAllListeners?.('data')
      stdin.destroy?.()
      try {
        const v = JSON.parse(raw)
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : null)
      } catch {
        resolve(null)
      }
    }
    const timer = setTimeout(finish, timeoutMs)
    stdin.setEncoding?.('utf8')
    stdin.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 65536) {
        raw = ''
        finish()
      }
    })
    stdin.on('end', finish)
    stdin.on('error', finish)
  })
}

export async function reportSessionInstance({ sessionId, env = {}, stateDir, fetchImpl = fetch } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim().toLowerCase() : ''
  if (!SESSION_ID.test(sid)) return { ok: false, reason: 'no-session-id' }
  const bearerEndpoint = String(env.TOKENSCOPE_BEARER_ENDPOINT || '').trim()
  if (!bearerEndpoint) return { ok: false, reason: 'not-configured' }
  const instanceId = bearerInstance(bearerEndpoint)
  if (!instanceId) return { ok: false, reason: 'bad-endpoint' }
  const url = bearerEndpoint.replace(/\/bearer$/, '/claude-sessions')
  if (url === bearerEndpoint) return { ok: false, reason: 'bad-endpoint' }
  try {
    assertSafeEndpoint(url, { allowLoopback: true })
  } catch {
    return { ok: false, reason: 'bad-endpoint' }
  }
  const dir = stateDir || claudeInstallStateDir()
  const token = readBoundAccessToken(readJson(accessCachePath('claude-code', dir)), bearerEndpoint)
  if (!token) return { ok: false, reason: 'no-token' }

  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  let res
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ claudeSessionId: sid }),
      signal: ctrl.signal,
      // why(security): never follow a redirect: it would re-send the credential to a URL the guard did not check.
      redirect: 'error',
    })
  } catch {
    return { ok: false, reason: 'fetch-failed' }
  } finally {
    clearTimeout(t)
  }
  if (res.status !== 204 && !res.ok) return { ok: false, reason: `http-${res.status}` }
  return { ok: true, instanceId }
}
