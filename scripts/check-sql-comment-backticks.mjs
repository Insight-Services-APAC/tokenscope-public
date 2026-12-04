#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ROOTS = ['server', 'shared', 'drizzle', 'app', 'tests']
const SKIP = new Set(['node_modules', '.nuxt', '.output', 'dist', '.git'])

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue
    const p = join(dir, entry)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|vue|mjs)$/.test(entry)) out.push(p)
  }
  return out
}

const offenders = []
for (const base of ROOTS) {
  const dir = join(root, base)
  try {
    statSync(dir)
  } catch {
    continue
  }
  for (const file of walk(dir)) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (/^\s*--/.test(line) && /(^|[^\\])`/.test(line)) {
        offenders.push(`${relative(root, file)}:${i + 1}  ${line.trim().slice(0, 90)}`)
      }
    })
  }
}

if (offenders.length) {
  console.error(
    '✗ backtick inside a SQL comment — this CLOSES the surrounding sql`` template,\n' +
      '  and the resulting parse error points at an unrelated later line.\n' +
      '  Drop the backticks; name the identifier in plain text.\n',
  )
  for (const o of offenders) console.error(`  ${o}`)
  process.exit(1)
}

console.warn('✓ no backticks inside SQL comments')
