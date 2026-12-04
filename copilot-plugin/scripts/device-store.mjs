// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/device-store.mjs. Re-generate with: npm run sync:copilot-plugin
import { join, posix, win32 } from 'node:path'
import { existsSync } from 'node:fs'
import { assertSafeEndpoint, unsafeEndpointError } from './endpoint-guard.mjs'

export const TOOLS = ['claude-code', 'copilot-cli']

function assertTool(tool) {
  if (!TOOLS.includes(tool)) throw new Error(`unknown tool: ${tool}`)
  return tool
}

export function deviceStorePath(tool, dir) {
  return join(dir, `config.${assertTool(tool)}.json`)
}

export function accessCachePath(tool, dir) {
  return join(dir, `oauth-access.${assertTool(tool)}.json`)
}

export function settingsFilesPath(tool, dir) {
  return join(dir, `settings-files.${assertTool(tool)}.json`)
}

export function isolatedSettingsFilesPath(tool, dir) {
  return join(dir, `isolated-settings-files.${assertTool(tool)}.json`)
}

// why(security): a helper record is quoted into a command line a shell runs every ~29 min, so it is strict: closed keys, closed tools, absolute state dir, no quote or control character.
export function assertHelperRecord(record, tool = undefined) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('helper record is not an object')
  for (const k of Object.keys(record)) {
    if (!['tool', 'platform', 'stateDir'].includes(k)) throw new Error(`helper record has unknown field ${k}`)
  }
  assertTool(record.tool)
  if (tool !== undefined && record.tool !== tool) throw new Error(`helper record names tool "${record.tool}", not "${tool}"`)
  if (typeof record.platform !== 'string' || !/^[a-z0-9]{1,16}$/.test(record.platform)) {
    throw new Error('helper record platform is not a platform name')
  }
  const out = { tool: record.tool, platform: record.platform }
  if (record.stateDir !== undefined) {
    const d = record.stateDir
    if (typeof d !== 'string' || !d || /[^\P{Cc}\x7f-\x9f]|"/u.test(d)) throw new Error('helper record stateDir is not usable')
    const abs = record.platform === 'win32' ? win32.isAbsolute(d) : posix.isAbsolute(d)
    if (!abs) throw new Error('helper record stateDir is not absolute')
    out.stateDir = d
  }
  return out
}

export function legacyStorePath(dir) {
  return join(dir, 'config.json')
}

export function bearerInstance(url) {
  let u
  try {
    u = new URL(String(url ?? ''))
  } catch {
    return ''
  }
  if (u.search || u.hash) return ''
  const pathname = u.pathname
  // why(security): match the end-anchored pathname only; an unanchored match let a crafted endpoint pass an ownership check, and the greedy .* picks the last segment like the shell helper.
  const m = /^(?:.*\/)?instances\/([^/]+)\/bearer$/.exec(pathname)
  return m ? m[1] : ''
}

export function attrsTool(attrs) {
  for (const part of String(attrs ?? '').split(',')) {
    const t = part.trim()
    if (t.startsWith('tool=')) return t.slice('tool='.length)
  }
  return ''
}

export function resolveStorePath(tool, dir) {
  const own = deviceStorePath(tool, dir)
  if (existsSync(own)) return own
  const legacy = legacyStorePath(dir)
  return existsSync(legacy) ? legacy : own
}

export function attrsInstance(attrs) {
  for (const part of String(attrs ?? '').split(',')) {
    const t = part.trim()
    if (t.startsWith('tokenscope.instance_id=')) return t.slice('tokenscope.instance_id='.length)
  }
  return ''
}

// why(security): every consumer that presents the cached token must check it was minted for bearerEndpoint.
export function readBoundAccessToken(cache, bearerEndpoint) {
  if (!cache || typeof cache !== 'object') return null
  const bound = typeof cache.bearer_endpoint === 'string' ? cache.bearer_endpoint : ''
  if (!bound || !bearerEndpoint || bound !== bearerEndpoint) return null
  return typeof cache.access_token === 'string' && cache.access_token ? cache.access_token : null
}

// why(security): throw the field name, never its value: the refresh token is among them and endpoints are untrusted.
export function assertStoreConsistent(tool, store) {
  assertTool(tool)
  const s = store ?? {}
  if (s.version !== 2) throw new Error(`store version is not 2`)
  if (s.tool !== tool) throw new Error(`store tool "${s.tool}" is not "${tool}"`)
  const str = (k) => (typeof s[k] === 'string' ? s[k] : '')
  for (const k of ['instance_id', 'oauth_refresh_token', 'oauth_token_endpoint', 'bearer_endpoint', 'otel_resource_attributes']) {
    if (!str(k)) throw new Error(`store has no ${k}`)
  }
  for (const k of ['tool', 'instance_id', 'oauth_refresh_token', 'oauth_token_endpoint', 'bearer_endpoint', 'oauth_client_id', 'otel_resource_attributes']) {
    if (/[^\P{Cc}\x7f-\x9f]|["\\]/u.test(str(k))) throw new Error(`store ${k} is not readable by the emit helper`)
  }
  for (const k of ['bearer_endpoint', 'oauth_token_endpoint']) {
    try {
      assertSafeEndpoint(s[k], { allowLoopback: true })
    } catch (err) {
      throw unsafeEndpointError(`store ${k}`, err)
    }
  }
  const instance = s.instance_id
  const attrs = s.otel_resource_attributes
  const t = attrsTool(attrs)
  if (t !== tool) throw new Error(`resource attributes name tool "${t}", not "${tool}"`)
  const ai = attrsInstance(attrs)
  if (ai !== instance) throw new Error(`resource attributes name instance "${ai}", not "${instance}"`)
  const bi = bearerInstance(s.bearer_endpoint)
  if (bi !== instance) throw new Error(`bearer endpoint addresses instance "${bi}", not "${instance}"`)
  if (s.helper !== undefined) assertHelperRecord(s.helper, tool)
  return s
}
