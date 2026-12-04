import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

const HOME = userInfo().homedir

function guarded(): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const f of ['config.json', 'config.claude-code.json', 'config.copilot-cli.json']) {
    const p = join(HOME, '.tokenscope', f)
    out[p] = existsSync(p) ? fingerprint(p) : null
  }
  const settings = join(HOME, '.claude', 'settings.json')
  if (existsSync(settings)) {
    const raw = readFileSync(settings)
    const meta = typeMode(settings)
    try {
      const s = JSON.parse(raw.toString('utf8'))
      out[`${settings}#env+helper`] = `${meta}:${sha(JSON.stringify({ env: s.env ?? null, otelHeadersHelper: s.otelHeadersHelper ?? null }))}`
    } catch {
      out[`${settings}#env+helper`] = `${meta}:unparseable:${sha(raw)}`
    }
  } else {
    out[`${settings}#env+helper`] = null
  }
  return out
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const typeMode = (p: string) => {
  const st = lstatSync(p)
  return `${st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : 'other'}:${(st.mode & 0o777).toString(8)}`
}
const fingerprint = (p: string) => `${typeMode(p)}:${sha(readFileSync(p))}`

export default function setup() {
  const before = guarded()
  return () => {
    const after = guarded()
    const changed = Object.keys(before).filter((k) => before[k] !== after[k])
    if (changed.length) {
      const msg =
        `The REAL device changed during the run (${changed.join(', ')}). ` +
        'Spawned hooks must use tests/unit/plugin/helpers/sandboxed-plugin.ts; anything minting must pass --state-dir. ' +
        'If a redeem or migration ran on this machine during the suite, re-run.'
      process.stderr.write(`\n\u001b[31mREAL DEVICE GUARD: ${msg}\u001b[0m\n\n`)
      process.on('exit', () => {
        process.exitCode = 1
      })
      throw new Error(msg)
    }
  }
}
