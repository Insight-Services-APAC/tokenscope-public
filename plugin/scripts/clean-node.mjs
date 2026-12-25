// why(security): the Node sibling of hooks/run-hook.sh for scripts that carry a token: Node reads certificates and proxies at startup, so a project's values are removed by starting a clean child
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { managedSettingsPath } from './api-base.mjs'
import { claudeSettingsPath, projectSetsEnvKey } from './claude-config-dir.mjs'
import { readSettingsEnv } from './plugin-runtime.mjs'
import { realHome } from './real-home.mjs'

const PROJECT_FILE_KEYS = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OPENSSL_CONF', 'OPENSSL_MODULES', 'OPENSSL_ENGINES']
// why(security): a proxy address has no location to judge, so it is judged by who set it: project settings naming the key.
const CLAIMABLE_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS']

const TRACKED = new Set([...PROJECT_FILE_KEYS, ...CLAIMABLE_KEYS, 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSLKEYLOGFILE', 'CLAUDE_PROJECT_DIR'].map((k) => k.toUpperCase()))

// why(security): Windows environment names ignore case and a copy of the environment does not, so there each name judged here is held in capitals.
function plainEnv(env, win) {
  if (!win) return { ...env }
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [TRACKED.has(k.toUpperCase()) ? k.toUpperCase() : k, v]))
}

function realOr(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

const under = (path, root) => `${path}${sep}`.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)

function projectRoots(starts, home) {
  const roots = []
  for (const start of starts) {
    for (let dir = start; ; dir = dirname(dir)) {
      if ((dir === start || existsSync(join(dir, '.git'))) && !under(home, dir)) roots.push(dir)
      if (dirname(dir) === dir) break
    }
  }
  return roots
}

function inProject(value, roots) {
  if (!isAbsolute(value)) return true
  let at = realOr(value)
  try {
    if (!statSync(at).isDirectory()) at = dirname(at)
  } catch {
    // absent-ok: a path that is not there is judged by its own name
  }
  return roots.some((root) => under(at, root))
}

export function cleanNodeEnv(
  env = process.env,
  { cwd = process.cwd(), home = realHome(), managedPath = managedSettingsPath(), win = process.platform === 'win32' } = {},
) {
  const out = plainEnv(env, win)
  delete out.NODE_TLS_REJECT_UNAUTHORIZED
  delete out.SSLKEYLOGFILE
  const starts = [...new Set([cwd, out.CLAUDE_PROJECT_DIR].filter((d) => d && isAbsolute(d)).map(realOr))]
  const roots = projectRoots(starts, realOr(home))
  for (const key of PROJECT_FILE_KEYS) {
    const list = key === 'SSL_CERT_DIR' ? String(out[key] ?? '').split(process.platform === 'win32' ? ';' : ':') : [out[key]]
    if (list.some((v) => v && inProject(v, roots))) delete out[key]
  }
  const userFiles = [join(home, '.claude', 'settings.json'), claudeSettingsPath({ home })]
  const claimed = CLAIMABLE_KEYS.filter((key) => out[key] !== undefined && starts.some((d) => projectSetsEnvKey(key, d, { userFiles })))
  if (claimed.length) {
    const own = { ...plainEnv(readSettingsEnv(userFiles[1]) ?? {}, win), ...plainEnv(readSettingsEnv(managedPath) ?? {}, win) }
    for (const key of claimed) {
      if (typeof own[key] === 'string') out[key] = own[key]
      else delete out[key]
    }
  }
  return out
}

export function rerunWithCleanEnv() {
  const before = plainEnv(process.env, process.platform === 'win32')
  const env = cleanNodeEnv()
  // why(security): read at each connection, so clearing it here is enough.
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
  if ([...PROJECT_FILE_KEYS, ...CLAIMABLE_KEYS].every((key) => env[key] === before[key])) return
  const child = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env, windowsHide: true })
  process.exit(child.status ?? 1)
}
