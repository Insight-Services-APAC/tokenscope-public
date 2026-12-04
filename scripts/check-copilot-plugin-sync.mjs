#!/usr/bin/env node

import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dir, '..')

const FILES = [
  'copilot-forwarder.mjs',
  'copilot-session.mjs',
  'copilot-emit.mjs',
  'copilot-usage.mjs',
  'is-main.mjs',
  'otlp-logs.mjs',
  'copilot-redeem.mjs',
  'tokenscope-project.mjs',
  'otel-headers-helper.sh',
  'otel-headers-helper.ps1',
  'emit-helper-spawn.mjs',
  'endpoint-guard.mjs',
  'argv-guard.mjs',
  'mcp-origin.mjs',
  'real-home.mjs',
  'managed-telemetry.mjs',
  'device-id.mjs',
  'claude-config-dir.mjs',
  'device-store.mjs',
  'trusted-git.mjs',
]

const SYNC_NOTE_SIGNATURE =
  'SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution.'

function stripSyncNote(content) {
  return content
    .split('\n')
    .filter((line) => !line.includes(SYNC_NOTE_SIGNATURE))
    .join('\n')
}

function checkVendoredCopies() {
  let failed = false

  for (const name of FILES) {
    const canonical = resolve(root, 'plugin/scripts', name)
    const vendored = resolve(root, 'copilot-plugin/scripts', name)

    if (!existsSync(canonical)) {
      console.error(`ERROR: canonical source missing: plugin/scripts/${name}`)
      failed = true
      continue
    }
    if (!existsSync(vendored)) {
      console.error(`ERROR: vendored copy missing: copilot-plugin/scripts/${name}`)
      console.error(`  Run: npm run sync:copilot-plugin`)
      failed = true
      continue
    }

    const canonicalNorm = stripSyncNote(readFileSync(canonical, 'utf8'))
    const vendoredNorm = stripSyncNote(readFileSync(vendored, 'utf8'))

    if (canonicalNorm !== vendoredNorm) {
      console.error(
        `DRIFT: copilot-plugin/scripts/${name} is out of sync with plugin/scripts/${name}`,
      )
      console.error(`  Run: npm run sync:copilot-plugin`)
      failed = true
    }
  }

  if (!failed) {
    console.log('✓  copilot-plugin/scripts/ is in sync with plugin/scripts/')
  }
  return !failed
}

function originOf(url) {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

export const CLAUDE_MCP_URL_TEMPLATE = '${user_config.server_url}/api/v1/mcp'

function literalConst(src, name) {
  const m = src.match(new RegExp(`${name}\\s*=\\s*'([^']*)'`))
  return m ? m[1] : null
}

export function readHostSources(repoRoot) {
  const read = (rel) => readFileSync(resolve(repoRoot, rel), 'utf8')
  const pluginDefault = JSON.parse(read('plugin/.claude-plugin/plugin.json'))?.userConfig
    ?.server_url?.default
  return {
    claudeApiBaseDefault: literalConst(read('plugin/scripts/api-base.mjs'), 'DEFAULT_API_BASE'),
    claudeOptionDefault: typeof pluginDefault === 'string' ? pluginDefault : null,
    claudeMcpUrl: JSON.parse(read('plugin/.mcp.json'))?.mcpServers?.tokenscope?.url ?? null,
    copilotMcpUrl: JSON.parse(read('copilot-plugin/.mcp.json'))?.mcpServers?.tokenscope?.url ?? null,
    copilotEnrollDefault: literalConst(read('copilot-plugin/scripts/enroll.mjs'), 'DEFAULT_API_BASE'),
    serverBundledOrigin: literalConst(read('shared/connect.ts'), 'COPILOT_PLUGIN_BUNDLED_ORIGIN'),
    serverClaudeDefault: literalConst(read('shared/connect.ts'), 'CLAUDE_PLUGIN_DEFAULT_ORIGIN'),
  }
}

export function checkApiHosts(src) {
  const errors = []
  if (src.claudeMcpUrl !== CLAUDE_MCP_URL_TEMPLATE) {
    errors.push(
      `plugin/.mcp.json mcpServers.tokenscope.url must be exactly ${CLAUDE_MCP_URL_TEMPLATE} (got ${JSON.stringify(src.claudeMcpUrl)})`,
    )
  }
  if (src.claudeOptionDefault === null) {
    errors.push('plugin/.claude-plugin/plugin.json has no string userConfig.server_url.default')
  }
  if (src.claudeApiBaseDefault === null) {
    errors.push('could not find DEFAULT_API_BASE in plugin/scripts/api-base.mjs')
  }
  if (
    src.claudeOptionDefault !== null &&
    src.claudeApiBaseDefault !== null &&
    src.claudeOptionDefault !== src.claudeApiBaseDefault
  ) {
    errors.push(
      `Claude defaults differ: plugin.json server_url.default ${JSON.stringify(src.claudeOptionDefault)} vs api-base.mjs DEFAULT_API_BASE ${JSON.stringify(src.claudeApiBaseDefault)}`,
    )
  }
  if (src.serverClaudeDefault === null) {
    errors.push('could not find CLAUDE_PLUGIN_DEFAULT_ORIGIN in shared/connect.ts')
  } else if (src.claudeOptionDefault !== null && src.serverClaudeDefault !== src.claudeOptionDefault) {
    errors.push(
      `the connect dialog's Claude default differs from the plugin's: shared/connect.ts CLAUDE_PLUGIN_DEFAULT_ORIGIN ${JSON.stringify(src.serverClaudeDefault)} vs plugin.json server_url.default ${JSON.stringify(src.claudeOptionDefault)}`,
    )
  }
  const shared = [
    { where: 'copilot-plugin/.mcp.json (mcpServers.tokenscope.url)', host: originOf(src.copilotMcpUrl) },
    { where: 'copilot-plugin/scripts/enroll.mjs (DEFAULT_API_BASE)', host: originOf(src.copilotEnrollDefault) },
    { where: 'shared/connect.ts (COPILOT_PLUGIN_BUNDLED_ORIGIN)', host: originOf(src.serverBundledOrigin) },
  ]
  if (src.claudeApiBaseDefault) {
    shared.push({
      where: 'plugin/scripts/api-base.mjs + plugin.json server_url.default',
      host: originOf(src.claudeApiBaseDefault),
    })
  }
  for (const { where, host } of shared) {
    if (!host) errors.push(`could not extract an API host from ${where}`)
  }
  if (shared.every((s) => s.host) && new Set(shared.map((s) => s.host)).size !== 1) {
    errors.push(
      'the packaged TokenScope API host differs between:\n' +
        shared.map(({ where, host }) => `    ${host}  <-  ${where}`).join('\n') +
        '\n  A partial update silently splits the plugin (MCP at one server, redeem at another). Update all of them together.',
    )
  }
  return { ok: errors.length === 0, errors, host: shared[0].host }
}

function main() {
  let failed = !checkVendoredCopies()
  const result = checkApiHosts(readHostSources(root))
  if (!result.ok) {
    for (const e of result.errors) console.error(`DRIFT: ${e}`)
    failed = true
  } else {
    console.log(
      `✓  API host consistent: Claude defaults + server_url template, Copilot .mcp.json + enroll, shared/connect.ts (${result.host})`,
    )
  }
  process.exit(failed ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
