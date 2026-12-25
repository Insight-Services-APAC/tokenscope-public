// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/repo-fingerprint.mjs. Re-generate with: npm run sync:copilot-plugin
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { SAFE_GIT_FLAGS, safeGitEnv, trustedGitPath } from './trusted-git.mjs'

// why(invariant): byte-for-byte mirror of shared/projects/repo-fingerprint.ts (plugins cannot import TypeScript); tests/unit/plugin/repo-fingerprint.test.ts runs both on the same inputs.
export const DEFAULT_REPO_HOST = 'github.com'

const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const GIT_TIMEOUT_MS = 2000

function clean(path) {
  const parts = path
    .replace(/[?#].*$/, '')
    .split('/')
    .filter((s) => s !== '')
  if (parts.length < 2) return null
  const last = parts[parts.length - 1].replace(/\.git$/i, '')
  const all = [...parts.slice(0, -1), last]
  return all.every((s) => SEGMENT.test(s) && s !== '.' && s !== '..') ? all : null
}

function split(input) {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]*@)?([^/:\s]+)(?::\d*)?\/(.+)$/i.exec(input)
  if (url) return { host: url[1], path: url[2] }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(input)
  if (scp) return { host: scp[1], path: scp[2] }
  const parts = input.split('/')
  if (parts.length >= 3 && parts[0].includes('.'))
    return { host: parts[0], path: parts.slice(1).join('/') }
  return { host: DEFAULT_REPO_HOST, path: input }
}

export function repoFingerprint(host, owner, name) {
  const key = `${host}/${owner}/${name}`.toLowerCase()
  return createHash('sha256').update(key, 'utf8').digest('hex')
}

export function parseRepoRef(input) {
  const text = String(input ?? '').trim()
  if (!text || text.length > 400) return null
  const s = split(text)
  if (!s || !HOST.test(s.host)) return null
  const host = s.host.toLowerCase()
  const segments = clean(s.path)
  if (!segments) return null
  if (host === DEFAULT_REPO_HOST && segments.length !== 2) return null
  const name = segments[segments.length - 1]
  const owner = segments.slice(0, -1).join('/')
  return { fingerprint: repoFingerprint(host, owner, name), host, owner, name }
}

function git(cwd, args, run) {
  const bin = trustedGitPath()
  if (!bin) return null
  try {
    return String(
      run(bin, [...SAFE_GIT_FLAGS, ...args], {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env: safeGitEnv(),
      }),
    ).trim()
  } catch {
    // absent-ok: no git, no repository or no such remote means no fingerprint
    return null
  }
}

// why(invariant): git reads a remote with no scheme and no `host:` as a path on this machine, so `/acme/web.git` is not github.com/acme/web and gets no fingerprint.
const NETWORK_REMOTE = /^(?:[a-z][a-z0-9+.-]*:\/\/|[^@:/\\\s]+@[^:/\\\s]+:|[^@:/\\\s]{2,}:)/i

function remoteFingerprint(url) {
  return url && !/^file:/i.test(url) && NETWORK_REMOTE.test(url) ? (parseRepoRef(url)?.fingerprint ?? null) : null
}

// why(security): reads only remote names and URLs through the absolute git binary; the URL is hashed here and never leaves the machine, only the fingerprint does.
export function readRepoFingerprint(cwd, run = execFileSync) {
  if (!cwd) return null
  const origin = remoteFingerprint(git(cwd, ['config', '--get', 'remote.origin.url'], run))
  if (origin) return origin
  const names = (git(cwd, ['remote'], run) ?? '')
    .split('\n')
    .map((n) => n.trim())
    .filter((n) => /^[A-Za-z0-9._-]{1,100}$/.test(n))
  const first = names.find((n) => n !== 'origin')
  if (!first) return null
  return remoteFingerprint(git(cwd, ['config', '--get', `remote.${first}.url`], run))
}

export const FINGERPRINT = /^[0-9a-f]{64}$/
