// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/mcp-origin.mjs. Re-generate with: npm run sync:copilot-plugin
// why(provider): a handoff code is redeemable only at the server that minted it, so the calling client's registration is consulted before the other client's.
// why(security): origins come from user-scope config or the installed bundle, never from argv, the environment or the repo's own .mcp.json.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { realHome } from './real-home.mjs'

function originFromMcpConfig(path) {
  try {
    if (!existsSync(path)) return null
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    const url = doc?.mcpServers?.tokenscope?.url
    if (typeof url !== 'string' || !url) return null
    return new URL(url).origin
  } catch {
    return null
  }
}

function originOf(url) {
  if (typeof url !== 'string' || !url) return null
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

function currentProjectKey() {
  try {
    return realpathSync(process.cwd())
  } catch {
    return process.cwd()
  }
}

// why(security): only this directory's project entry is consulted; scanning every project would let an unrelated registration decide where the handoff code is redeemed.
function originFromClaudeUserConfig(home) {
  const path = join(home, '.claude.json')
  try {
    if (!existsSync(path)) return null
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    const scoped = originOf(doc?.projects?.[currentProjectKey()]?.mcpServers?.tokenscope?.url)
    if (scoped) return scoped
    return originOf(doc?.mcpServers?.tokenscope?.url)
  } catch {
    // Unreadable or not JSON — treat as "no registration here".
    return null
  }
}

// why(security): realHome(), not homedir(): the result is the API base a handoff code is POSTed to, and a planted $HOME could name it.
export function discoverMcpOrigin(scriptsDir, { client, home = realHome() } = {}) {
  if (client !== 'claude' && client !== 'copilot') {
    throw new TypeError(
      `discoverMcpOrigin requires client: 'claude' | 'copilot' (got ${JSON.stringify(client)})`,
    )
  }
  const claudeProbe = () => originFromClaudeUserConfig(home)
  const copilotProbe = () => originFromMcpConfig(join(home, '.copilot', 'mcp-config.json'))
  const ownFirst = client === 'copilot' ? [copilotProbe, claudeProbe] : [claudeProbe, copilotProbe]
  const candidates = [
    // why(security): the working directory's own .mcp.json is never a candidate: it is repo-supplied and would redirect a live single-use code.
    ...ownFirst,
    // why(provider): Claude's bundle ships a templated server_url that is not a URL, so it yields null; no template is expanded here.
    () => originFromMcpConfig(join(scriptsDir, '..', '.mcp.json')),
    () => originFromMcpConfig(join(scriptsDir, '.mcp.json')),
  ]
  for (const probe of candidates) {
    const origin = probe()
    if (origin) return origin
  }
  return null
}
