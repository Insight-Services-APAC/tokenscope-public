#!/usr/bin/env node

import { readFileSync, writeFileSync, statSync, chmodSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dir, '..')

const FILES = [
  { name: 'copilot-forwarder.mjs', type: 'js' },
  { name: 'copilot-session.mjs', type: 'js' },
  { name: 'otlp-logs.mjs', type: 'js' },
  { name: 'copilot-redeem.mjs', type: 'js' },
  { name: 'tokenscope-project.mjs', type: 'js' },
  { name: 'otel-headers-helper.sh', type: 'sh' },
  { name: 'otel-headers-helper.ps1', type: 'sh' },
  { name: 'emit-helper-spawn.mjs', type: 'js' },
  { name: 'endpoint-guard.mjs', type: 'js' },
  { name: 'argv-guard.mjs', type: 'js' },
  { name: 'mcp-origin.mjs', type: 'js' },
  { name: 'device-store.mjs', type: 'js' },
  { name: 'real-home.mjs', type: 'js' },
  { name: 'managed-telemetry.mjs', type: 'js' },
  { name: 'device-id.mjs', type: 'js' },
  { name: 'claude-config-dir.mjs', type: 'js' },
  { name: 'trusted-git.mjs', type: 'js' },
  { name: 'copilot-emit.mjs', type: 'js' },
  { name: 'copilot-usage.mjs', type: 'js' },
  { name: 'is-main.mjs', type: 'js' },
]

const JS_NOTE = (name) =>
  `// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/${name}. Re-generate with: npm run sync:copilot-plugin`
const SH_NOTE = (name) =>
  `# SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/${name}. Re-generate with: npm run sync:copilot-plugin`

for (const { name, type } of FILES) {
  const src = resolve(root, 'plugin/scripts', name)
  const dst = resolve(root, 'copilot-plugin/scripts', name)

  const content = readFileSync(src, 'utf8')
  const note = type === 'sh' ? SH_NOTE(name) : JS_NOTE(name)

  const lines = content.split('\n')
  const output = lines[0].startsWith('#!')
    ? [lines[0], note, ...lines.slice(1)].join('\n')
    : [note, ...lines].join('\n')

  writeFileSync(dst, output, { encoding: 'utf8' })

  const srcMode = statSync(src).mode
  if (srcMode & 0o111) chmodSync(dst, srcMode)

  console.log(`  ✓  ${name}`)
}

console.log('\nDone. Run npm run check:copilot-plugin-sync to verify parity.')
