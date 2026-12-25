#!/usr/bin/env node
import { isMainModule } from './is-main.mjs'
import { postWork, resolveCredential } from './work-client.mjs'
import { rerunWithCleanEnv } from './clean-node.mjs'

const VALUE_FLAGS = {
  '--session': 'session_id',
  '--activity': 'activity',
  '--work-item': 'work_item',
  '--use-case': 'use_case',
  '--from': 'from',
  '--source': 'source',
  '--tool': 'tool',
}
const SOURCES = ['person', 'orchestrator']

export function parseSetWorkArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--delivered') {
      out.delivered = true
      continue
    }
    const key = VALUE_FLAGS[flag]
    if (!key || key in out || i + 1 >= argv.length) throw new Error(`unexpected argument: ${flag}`)
    out[key] = argv[++i]
  }
  if (!out.session_id) throw new Error('--session is required')
  if (out.activity === undefined && !(out.delivered && out.work_item)) {
    throw new Error('--activity is required unless --delivered marks a --work-item')
  }
  out.source ??= 'orchestrator'
  if (!SOURCES.includes(out.source)) throw new Error('--source must be orchestrator or person')
  out.tool ??= 'claude-code'
  if (out.tool !== 'claude-code' && out.tool !== 'copilot-cli') throw new Error('--tool must be claude-code or copilot-cli')
  return out
}

export async function runSetWork(argv, { env, dir, fetchImpl } = {}) {
  const { tool, ...body } = parseSetWorkArgs(argv)
  const cred = resolveCredential({ tool, dir, env })
  if (!cred.ok) return { code: 1, out: { ok: false, error: cred.reason } }
  const r = await postWork({ cred, body, fetchImpl })
  if (!r.ok) return { code: 1, out: { ok: false, error: r.reason, ...(r.detail ? { detail: r.detail } : {}) } }
  return { code: r.result.applied ? 0 : 2, out: r.result }
}

if (isMainModule(import.meta.url)) {
  rerunWithCleanEnv()
  try {
    const rt = await import('./plugin-runtime.mjs')
    const argv = process.argv.slice(2)
    const tool = argv[argv.indexOf('--tool') + 1] === 'copilot-cli' ? 'copilot-cli' : 'claude-code'
    const dir = tool === 'copilot-cli' ? rt.trustedStateDir() : rt.claudeInstallStateDir()
    const { code, out } = await runSetWork(argv, { env: rt.trustedGlobalSettingsEnv(), dir })
    process.stdout.write(`${JSON.stringify(out)}\n`)
    process.exit(code)
  } catch (err) {
    process.stderr.write(`[tokenscope] ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}
