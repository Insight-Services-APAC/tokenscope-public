#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isMainModule } from '../scripts/is-main.mjs'
import { WORK_RULES } from '../scripts/work-rules.mjs'
import { rerunWithCleanEnv } from '../scripts/clean-node.mjs'

const TOOL = 'claude-code'
const FEED_FLAG = '--feed'

const filePathOf = (input) => {
  const ti = input?.tool_input
  const p = typeof ti?.file_path === 'string' ? ti.file_path : typeof ti?.notebook_path === 'string' ? ti.notebook_path : null
  return p ? p.slice(0, 300) : null
}

export function toolEventFrom(input, rules = WORK_RULES) {
  const name = typeof input?.tool_name === 'string' ? input.tool_name : ''
  const failed = input?.hook_event_name === 'PostToolUseFailure'
  if (rules.shellTools.includes(name)) {
    const command = input?.tool_input?.command
    return typeof command === 'string' && command ? { kind: 'command', toolName: name, command, failed } : null
  }
  if (rules.editTools.includes(name)) return { kind: 'edit', toolName: name, command: null, path: filePathOf(input), failed }
  if (rules.readTools.includes(name)) return { kind: 'read', toolName: name, command: null, failed }
  return null
}

// why(security): the child gets the command, an edited file's path (matched against path rules there, never sent), the ids that find the call in the transcript and nothing else: never an edited file's content or a tool's output.
export function slimHookInput(input) {
  const tool_input = {}
  if (typeof input?.tool_input?.command === 'string') tool_input.command = input.tool_input.command
  const file = filePathOf(input)
  if (file) tool_input.file_path = file
  return {
    hook_event_name: input?.hook_event_name,
    tool_name: input?.tool_name,
    tool_input,
    session_id: input?.session_id,
    cwd: input?.cwd,
    transcript_path: typeof input?.transcript_path === 'string' ? input.transcript_path : undefined,
    tool_use_id: typeof input?.tool_use_id === 'string' ? input.tool_use_id : undefined,
  }
}

export async function runWorkDetectHook({ dir, env, stdin = process.stdin, fetchImpl, run, runGh } = {}) {
  const { detectionEffective } = await import('../scripts/work-client.mjs')
  if (!detectionEffective(dir, TOOL)) return { ran: false, reason: 'detection-off' }
  const { readHookInput } = await import('../scripts/session-report.mjs')
  const input = await readHookInput({ stdin })
  const ev = toolEventFrom(input)
  if (!ev) return { ran: false, reason: 'not-a-work-tool' }
  const { handleClaudeCalls } = await import('../scripts/work-feed.mjs')
  const { readIssuedAtMs, readToolCalls } = await import('../scripts/transcript-time.mjs')
  const issuedAt = readIssuedAtMs(input.transcript_path, input.tool_use_id)
  const current = { id: typeof input.tool_use_id === 'string' ? input.tool_use_id : `hook-${Date.now()}`, ...ev, from: issuedAt === null ? undefined : new Date(issuedAt).toISOString() }
  const r = await handleClaudeCalls({
    transcriptPath: input.transcript_path,
    readCalls: readToolCalls,
    current,
    tool: TOOL,
    sessionId: input.session_id,
    cwd: typeof input.cwd === 'string' ? input.cwd : process.cwd(),
    dir,
    env,
    fetchImpl,
    run,
    runGh,
  })
  return { ran: true, ...r }
}

// why(perf): the repository lookups and the post run in a detached child, so the tool call never waits on them; the child gets only the fields the rules read, never an edited file's content.
export async function handOffWorkDetect({
  dir,
  stdin = process.stdin,
  spawnImpl = spawn,
  execPath = process.execPath,
  script = fileURLToPath(import.meta.url),
} = {}) {
  const { detectionEffective } = await import('../scripts/work-client.mjs')
  if (!detectionEffective(dir, TOOL)) return { handed: false, reason: 'detection-off' }
  const { readHookInput } = await import('../scripts/session-report.mjs')
  const input = await readHookInput({ stdin })
  if (!toolEventFrom(input)) return { handed: false, reason: 'not-a-work-tool' }
  const child = spawnImpl(execPath, [script, FEED_FLAG], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  })
  await new Promise((resolve) => {
    child.on('error', resolve)
    child.stdin.on('error', resolve)
    child.stdin.end(JSON.stringify(slimHookInput(input)), resolve)
  })
  child.unref()
  return { handed: true }
}

if (isMainModule(import.meta.url)) {
  rerunWithCleanEnv()
  try {
    const { claudeInstallStateDir, trustedGlobalSettingsEnv } = await import('../scripts/plugin-runtime.mjs')
    if (process.argv[2] === FEED_FLAG) {
      await runWorkDetectHook({ dir: claudeInstallStateDir(), env: trustedGlobalSettingsEnv() })
    } else {
      await handOffWorkDetect({ dir: claudeInstallStateDir() })
    }
  } catch {
    // why(invariant): fail open, detection never blocks or fails a tool call
  }
  process.exit(0)
}
