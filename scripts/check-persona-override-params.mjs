#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PARAMS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'parameters')
const ALLOWED_DEMO_ENVS = new Set(['sandbox'])

function paramValue(body, name) {
  const line = body
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .find((l) => new RegExp(`^\\s*param\\s+${name}\\s*=`).test(l))
  if (!line) return null
  const m = line.match(/=\s*'([^']*)'/)
  if (m) return m[1]
  const b = line.match(/=\s*(true|false)\b/)
  return b ? b[1] : null
}

let failed = false
for (const file of readdirSync(PARAMS_DIR).filter((f) => f.endsWith('.bicepparam'))) {
  const body = readFileSync(join(PARAMS_DIR, file), 'utf8')
  const on = paramValue(body, 'allowPersonaOverride') === 'true'
  const env = paramValue(body, 'env')
  if (on && env !== null && !ALLOWED_DEMO_ENVS.has(env)) {
    console.error(`✗ ${file}: allowPersonaOverride=true with env='${env}' — only env='sandbox' may be demo-capable.`)
    failed = true
  }
  if (on && env === null) {
    console.error(`✗ ${file}: allowPersonaOverride=true but no \`param env\` to verify against — refuse to assume.`)
    failed = true
  }
}

if (failed) {
  console.error("\nallowPersonaOverride may be true ONLY in a bicepparam whose `param env` is 'sandbox'.")
  process.exit(1)
}
process.stdout.write('✓ allowPersonaOverride params consistent with the demo-capable allowlist (sandbox only).\n')
