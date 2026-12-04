import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const BASELINE_FILE = 'quality-baseline.json'

export function validateBaseline(baseline, where) {
  const fail = (why) => {
    throw new Error(`${where}: ${why}. Expected { "<rule>": { "<file>": <non-negative integer> } }.`)
  }
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) fail('not an object')
  for (const [rule, files] of Object.entries(baseline)) {
    if (!files || typeof files !== 'object' || Array.isArray(files)) fail(`rule "${rule}" is not an object`)
    for (const [file, n] of Object.entries(files)) {
      if (!Number.isInteger(n) || n < 0) fail(`"${rule}" -> "${file}" is ${JSON.stringify(n)}`)
    }
  }
  return baseline
}

export function readBaseline(root) {
  const p = join(root, BASELINE_FILE)
  if (!existsSync(p)) return {}
  return validateBaseline(JSON.parse(readFileSync(p, 'utf8')), BASELINE_FILE)
}

export function formatBaseline(baseline) {
  const out = {}
  for (const rule of Object.keys(baseline).sort()) {
    const files = {}
    for (const file of Object.keys(baseline[rule]).sort()) {
      if (baseline[rule][file] > 0) files[file] = baseline[rule][file]
    }
    out[rule] = files
  }
  return JSON.stringify(out, null, 2) + '\n'
}

export function writeBaseline(root, baseline) {
  writeFileSync(join(root, BASELINE_FILE), formatBaseline(baseline))
}

export function compareRule(ceiling, current, isGone) {
  const grown = []
  const shrunk = []
  const fresh = []
  for (const [file, now] of Object.entries(current)) {
    if (file in ceiling) {
      const was = ceiling[file]
      if (now > was) grown.push({ file, was, now })
      else if (now < was) shrunk.push({ file, was, now })
    } else if (now > 0) {
      fresh.push({ file, was: 0, now })
    }
  }
  const goneBudget = Object.entries(ceiling)
    .filter(([file]) => isGone(file))
    .reduce((sum, [, n]) => sum + n, 0)
  const freshSum = fresh.reduce((sum, f) => sum + f.now, 0)
  const moved = freshSum <= goneBudget ? fresh : []
  if (freshSum > goneBudget) grown.push(...fresh)
  const byFile = (a, b) => a.file.localeCompare(b.file)
  return { grown: grown.sort(byFile), shrunk: shrunk.sort(byFile), moved: moved.sort(byFile) }
}

export function readBaseBaseline(root) {
  const ref = `origin/${process.env.GITHUB_BASE_REF || 'main'}`
  try {
    const text = readBaseText(root, BASELINE_FILE, ref)
    return { ref, baseline: validateBaseline(JSON.parse(text), `${ref}:${BASELINE_FILE}`) }
  } catch (e) {
    if (e instanceof Error && e.message.includes(BASELINE_FILE + ':')) throw e
    return { ref, baseline: null }
  }
}

export function readBaseText(root, file, ref = `origin/${process.env.GITHUB_BASE_REF || 'main'}`) {
  return execFileSync('git', ['show', `${ref}:${file}`], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}
