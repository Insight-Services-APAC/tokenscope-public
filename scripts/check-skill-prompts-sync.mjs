#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateAll, toLf } from './sync-skill-prompts.mjs'

const rootArg = process.argv.indexOf('--root')
const root = rootArg > 0 ? resolve(process.argv[rootArg + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..')

if (!existsSync(resolve(root, 'docs/skills/tokenscope'))) {
  console.log(
    '✓  skill-prompts: docs/skills/tokenscope is absent — this tree does not carry the prompt sources (the public mirror drops them); the generated copies are authoritative here. source absent, nothing to check.',
  )
  process.exit(0)
}

const drifted = []
for (const [path, expected] of Object.entries(generateAll(root))) {
  let actual = ''
  try {
    actual = toLf(readFileSync(resolve(root, path), 'utf8'))
  } catch {
    // absent-ok: a missing target is reported as drifted below
  }
  if (expected !== actual) drifted.push(path)
}

if (drifted.length > 0) {
  console.error('✗  generated copies are STALE vs docs/skills/tokenscope/*.md:')
  for (const p of drifted) console.error(`   - ${p}`)
  console.error('   Run:  npm run sync:skill-prompts   (then commit the regenerated files)')
  process.exit(1)
}
console.log('✓  skill prompts, plugin setup command and Copilot skills are in sync with docs/skills/tokenscope/*.md')
