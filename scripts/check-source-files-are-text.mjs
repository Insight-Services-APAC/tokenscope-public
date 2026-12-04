#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function repoRoot(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim()
  } catch {
    return SCRIPT_ROOT
  }
}

const ROOT = SCRIPT_ROOT

export const BINARY_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'tiff',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'jar',
  'mp3', 'mp4', 'webm', 'mov', 'wav', 'ogg',
  'wasm', 'node', 'so', 'dylib', 'dll', 'exe', 'bin', 'class',
  'thumbnail',
])

export function isBinaryAsset(p) {
  const base = p.slice(p.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  if (dot === -1) return false
  const ext = base.slice(dot + 1).toLowerCase()
  if (!ext) return false
  return BINARY_EXTS.has(ext)
}

export function candidateFiles(base = ROOT) {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: base,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  })
  return out
    .toString('utf8')
    .split('\u0000')
    .filter(Boolean)
    .filter((p) => !isBinaryAsset(p))
}

export function findOffenders(files, base = ROOT) {
  const offenders = []
  for (const f of files) {
    const abs = join(base, f)
    let buf
    try {
      if (!statSync(abs).isFile()) continue
      buf = readFileSync(abs)
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ELOOP')) continue
      throw new Error(`could not read tracked file ${f}: ${err?.message ?? err}`, { cause: err })
    }
    let count = 0
    for (const b of buf) if (b === 0) count += 1
    if (count > 0) offenders.push({ file: f, count })
  }
  return offenders
}

function main() {
  const root = repoRoot()
  const files = candidateFiles(root)
  const offenders = findOffenders(files, root)

  if (offenders.length > 0) {
    for (const o of offenders) {
      console.error(
        `::error file=${o.file}::${o.count} NUL byte(s). This makes the file binary to ripgrep, grep, diffs and linters, so every text-based sweep silently skips it. Write the NUL as your language's escape instead (TypeScript/JS: the six characters backslash-u-0-0-0-0) — same runtime character, plain-text source. NOTE: in Postgres SQL a standard-conforming string does NOT interpret backslash escapes; use E'\\\\x00' or CHR(0) there. If the file is a binary asset, add its extension to BINARY_EXTS in scripts/check-source-files-are-text.mjs.`,
      )
    }
    console.error(`\n${offenders.length} tracked file(s) contain NUL bytes.`)
    process.exit(1)
  }

  console.log(`✓ ${files.length} tracked non-binary files contain no NUL bytes`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
}
