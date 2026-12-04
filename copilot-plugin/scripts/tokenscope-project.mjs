// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/tokenscope-project.mjs. Re-generate with: npm run sync:copilot-plugin
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { createHash } from 'node:crypto'

export function findTokenscopeFile(startDir) {
  let dir = resolve(startDir)
  const root = resolve('/')
  while (true) {
    const candidate = join(dir, '.tokenscope')
    if (isFile(candidate)) return candidate
    if (dir === root) return null
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function isFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

export function parseTokenscope(filePath) {
  const text = readFileSync(filePath, 'utf8')
  const lines = text.split(/\r?\n/)
  const out = { project: {}, optional: {} }
  let inProject = false
  const meaningful = []

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').replace(/\s+$/, '')
    if (line.trim() === '') continue
    meaningful.push(line.trim())
    if (/^[A-Za-z][A-Za-z0-9_-]*:\s*$/.test(line)) {
      const key = line.split(':')[0]
      inProject = key === 'project'
      continue
    }
    const m = /^(\s*)([A-Za-z][A-Za-z0-9_-]*):\s*"?([^"]*?)"?\s*$/.exec(line)
    if (!m) continue
    const [, indent, key, value] = m
    if (indent.length > 0 && inProject) {
      if (key === 'code' || key === 'id' || key === 'name') {
        out.project[key] = value
      }
    } else if (indent.length === 0) {
      inProject = false
      if (key === 'client' || key === 'practice' || key === 'engagement_type' || key === 'pm') {
        out.optional[key] = value
      }
    }
  }

  if (meaningful.length === 1 && !meaningful[0].includes(':') && isSafeProjectCode(meaningful[0])) {
    out.project.code = meaningful[0]
  }
  return out
}

export function computeCodeHash(code) {
  return createHash('sha256').update(code).digest('hex')
}

// why(security): .tokenscope is repo-controlled, so project.code is charset-checked at the parse boundary.
const SAFE_PROJECT_CODE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/

const SAFE_ACTIVITY = /^[A-Za-z0-9][A-Za-z0-9 _&/.()+-]{0,63}$/

export function readFolderActivity(dir) {
  const file = join(dir, '.claude', 'settings.local.json')
  try {
    if (!lstatSync(file).isFile()) return null
    const value = JSON.parse(readFileSync(file, 'utf8'))?.tokenscope?.activity
    if (typeof value !== 'string') return null
    const label = value.trim()
    return SAFE_ACTIVITY.test(label) ? label : null
  } catch {
    return null
  }
}

export function findFolderActivity(startDir) {
  let dir = resolve(startDir)
  for (let i = 0; i < 256; i++) {
    try {
      lstatSync(join(dir, '.claude', 'settings.local.json'))
      return readFolderActivity(dir)
    } catch {
      /* no file here: keep walking */
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

export function isSafeProjectCode(code) {
  return typeof code === 'string' && SAFE_PROJECT_CODE.test(code)
}

export function resolveRepoProjectCode({ arg, cwd }) {
  if (arg && arg.trim()) {
    return { code: arg.trim(), source: 'arg', tokenscopePath: null }
  }
  const tsPath = findTokenscopeFile(cwd)
  if (tsPath) {
    const fileData = parseTokenscope(tsPath)
    if (fileData?.project?.code && isSafeProjectCode(fileData.project.code)) {
      return { code: fileData.project.code, source: 'tokenscope', tokenscopePath: tsPath }
    }
    // why(security): the rejected value is not echoed: .tokenscope is repo-controlled and this message reaches a log.
    if (fileData?.project?.code) {
      throw new Error(
        `.tokenscope at ${tsPath} has a project.code that is not usable as a project code — ` +
          'it must start alphanumeric and contain only letters, digits, dot, underscore, hyphen or ' +
          'slash (max 64 chars). Fix the value; the repo stays untagged until then.',
      )
    }
    throw new Error(
      `.tokenscope at ${tsPath} has no project.code — add one (the canonical project code).`,
    )
  }
  throw new Error(
    'Could not resolve a project code — bind the repo via the project MCP prompt, or add a committed .tokenscope with project.code at the repo root.',
  )
}
