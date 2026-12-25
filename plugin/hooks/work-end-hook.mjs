#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isMainModule } from '../scripts/is-main.mjs'
import { rerunWithCleanEnv } from '../scripts/clean-node.mjs'

const TOOL = 'claude-code'
const FEED_FLAG = '--feed'
const END_BUSY_TRIES = 3

export function slimEndInput(input) {
  return {
    hook_event_name: input?.hook_event_name,
    session_id: input?.session_id,
    cwd: input?.cwd,
    transcript_path: typeof input?.transcript_path === 'string' ? input.transcript_path : undefined,
  }
}

export async function runWorkEndHook({
  dir,
  env,
  stdin = process.stdin,
  fetchImpl,
  run,
  runGh,
} = {}) {
  const { detectionEffective } = await import('../scripts/work-client.mjs')
  if (!detectionEffective(dir, TOOL)) return { ran: false, reason: 'detection-off' }
  const { readHookInput } = await import('../scripts/session-report.mjs')
  const input = await readHookInput({ stdin })
  const { deliverStrandedStretches, handleClaudeCalls, handleSessionEnd } = await import('../scripts/work-feed.mjs')
  const { readToolCalls } = await import('../scripts/transcript-time.mjs')
  const cwd = typeof input?.cwd === 'string' ? input.cwd : process.cwd()
  // why(invariant): the calls after the session's last hook (all of them, in a session of only reading) are fed from the transcript before the end decides on Review, so an organisation rule on a read still classifies it and the session's reads are counted once.
  if (typeof input?.session_id === 'string') {
    // why(invariant): each batch holds the lock for at most its deadline; the end (a detached child, past the hook's own limit) reads on, batch after batch, until the whole transcript is fed, and only then decides on Review. A batch that makes no progress, or a lock that stays held, ends it without deciding, so Review is never judged on a half-read session.
    let busy = 0
    for (;;) {
      const r = await handleClaudeCalls({ transcriptPath: input?.transcript_path, readCalls: readToolCalls, final: true, tool: TOOL, sessionId: input.session_id, cwd, dir, env, fetchImpl, run, runGh })
      if (r?.reason === 'busy') {
        busy += 1
        if (busy >= END_BUSY_TRIES) return { ran: true, reason: 'busy' }
        continue
      }
      if (!r?.more) break
      if (!r.fed) return { ran: true, reason: 'no-progress' }
    }
  }
  const r = await handleSessionEnd({
    tool: TOOL,
    sessionId: input?.session_id,
    cwd,
    dir,
    env,
    fetchImpl,
    run,
    runGh,
  })
  // why(invariant): this child runs after Claude Code has gone, so it is where an earlier session's stretches that could not be sent get their next try, without slowing any start.
  // absent-ok: a failed try leaves those stretches waiting for the next session end
  await deliverStrandedStretches({ tool: TOOL, dir, env, fetchImpl, skipSessionId: input?.session_id }).catch(() => 0)
  return { ran: true, ...r }
}

// why(perf): Claude Code gives a SessionEnd hook only a moment before it exits, so the hook hands the end of the session to a detached child and returns; the child reads git and posts after Claude Code has gone.
export async function handOffWorkEnd({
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
  if (typeof input?.session_id !== 'string') return { handed: false, reason: 'no-session-id' }
  const child = spawnImpl(execPath, [script, FEED_FLAG], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  })
  await new Promise((resolve) => {
    child.on('error', resolve)
    child.stdin.on('error', resolve)
    child.stdin.end(JSON.stringify(slimEndInput(input)), resolve)
  })
  child.unref()
  return { handed: true }
}

if (isMainModule(import.meta.url)) {
  rerunWithCleanEnv()
  try {
    const { claudeInstallStateDir, trustedGlobalSettingsEnv } =
      await import('../scripts/plugin-runtime.mjs')
    if (process.argv[2] === FEED_FLAG) {
      await runWorkEndHook({ dir: claudeInstallStateDir(), env: trustedGlobalSettingsEnv() })
    } else {
      await handOffWorkEnd({ dir: claudeInstallStateDir() })
    }
  } catch {
    // why(invariant): fail open, detection never blocks or fails the end of a session
  }
  process.exit(0)
}
