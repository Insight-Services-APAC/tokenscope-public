// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/device-id.mjs. Re-generate with: npm run sync:copilot-plugin
// why(security): print only fixed non-secret identity fields; both stores hold the durable credential beside the id, so setup names this command, not the file.
// why(security): the ~/.tokenscope store is read from realHome(), where its writer puts it, so a moved $HOME cannot supply an instance_id to rotate; ~/.claude follows homedir() as Claude Code does.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isMainModule } from './is-main.mjs'
import { realHome } from './real-home.mjs'
import { resolveStorePath } from './device-store.mjs'
import { resolveClaudeConfigDir } from './claude-config-dir.mjs'

const EMIT_TOOLS = ['claude-code', 'copilot-cli']

// why(security): every branch returns this fixed key set; never spread a parsed store into it, so no future store key can leak.
function result({ enrolled = false, tool = null, instanceId = null, bearerHost = null, reason = null }) {
  return {
    enrolled,
    tool,
    instance_id: instanceId,
    bearer_host: bearerHost,
    reason,
    platform: process.platform,
    node: process.version,
  }
}

export function hostOf(endpoint) {
  try {
    return new URL(String(endpoint ?? '').trim()).host.toLowerCase() || null
  } catch {
    return null
  }
}

// why(security): compare keys literally after splitting on commas; a regex built from the key is an injection and SyntaxError risk.
export function attrValue(attrs, key) {
  if (typeof attrs !== 'string') return null
  for (const field of attrs.split(',')) {
    const eq = field.indexOf('=')
    if (eq === -1) continue
    if (field.slice(0, eq).trimStart() !== key) continue
    const v = field.slice(eq + 1).trim()
    return v === '' ? null : v
  }
  return null
}

export function readClaudeDevice(settings, wantTool = 'claude-code') {
  const env = settings && typeof settings.env === 'object' && settings.env ? settings.env : null
  if (!env) return result({ reason: 'no-enrolment' })
  const attrs = env.OTEL_RESOURCE_ATTRIBUTES
  const instanceId = attrValue(attrs, 'tokenscope.instance_id')
  if (!instanceId) return result({ reason: 'no-enrolment' })
  const tool = attrValue(attrs, 'tool') ?? 'claude-code'
  const bearerHost = hostOf(env.TOKENSCOPE_BEARER_ENDPOINT)
  if (tool !== wantTool) return result({ tool, bearerHost, reason: 'tool-mismatch' })
  return result({ enrolled: true, tool, instanceId, bearerHost })
}

export function readCopilotDevice(config, wantTool = 'copilot-cli') {
  if (!config || typeof config !== 'object') return result({ reason: 'no-enrolment' })
  const instanceId = typeof config.instance_id === 'string' ? config.instance_id.trim() : ''
  if (!instanceId) return result({ reason: 'no-enrolment' })
  const tool =
    (typeof config.tool === 'string' && config.tool) ||
    attrValue(config.otel_resource_attributes, 'tool') ||
    'copilot-cli'
  const bearerHost = hostOf(config.bearer_endpoint)
  if (tool !== wantTool) return result({ tool, bearerHost, reason: 'tool-mismatch' })
  return result({ enrolled: true, tool, instanceId, bearerHost })
}

function readJson(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function deviceIdentity(tool = 'claude-code', home = undefined) {
  if (!EMIT_TOOLS.includes(tool)) return result({ reason: 'unknown-tool' })
  if (tool === 'copilot-cli') {
    const cfg = readJson(resolveStorePath('copilot-cli', join(home ?? realHome(), '.tokenscope')))
    return cfg === null ? result({ reason: 'no-enrolment' }) : readCopilotDevice(cfg, tool)
  }
  const configDir = resolveClaudeConfigDir({ home: home ?? homedir() })
  const settingsFile = join(configDir.dir, 'settings.json')
  const settings = readJson(settingsFile)
  const own = settings === null ? result({ reason: 'no-enrolment' }) : readClaudeDevice(settings, tool)
  const cleanlyAbsent = settings !== null || !existsSync(settingsFile)
  if (own.reason === 'no-enrolment' && configDir.source === 'env' && cleanlyAbsent) {
    const store = readJson(resolveStorePath('claude-code', join(home ?? realHome(), '.tokenscope')))
    if (store !== null && store.tool === 'claude-code') return readCopilotDevice(store, tool)
  }
  return own
}

export function parseArgs(argv) {
  const i = argv.indexOf('--tool')
  if (i !== -1 && argv[i + 1]) return argv[i + 1]
  const eq = argv.find((a) => a.startsWith('--tool='))
  return eq ? eq.slice('--tool='.length) : 'claude-code'
}

const isMain = isMainModule(import.meta.url)
if (isMain) {
  console.log(JSON.stringify(deviceIdentity(parseArgs(process.argv.slice(2))), null, 2))
}
