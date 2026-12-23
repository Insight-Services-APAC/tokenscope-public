import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parseHelperCommand } from './env-builder.mjs'
import { newerVersion } from './stale-install.mjs'
import { readToolCalls } from './transcript-time.mjs'
import { statePath } from './work-feed.mjs'

// why(invariant): the hook hands its work to a detached child, so a finished call has this long to leave its state file before its absence means anything.
const SETTLE_MS = 60_000
// why(invariant): the same tools as the PostToolUse matcher in hooks/hooks.json; any other tool never starts the hook.
const HOOKED = new Set(['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

function transcriptOf(configDir, sessionId) {
  const projects = join(configDir, 'projects')
  try {
    for (const name of readdirSync(projects)) {
      const file = join(projects, name, `${sessionId}.jsonl`)
      if (existsSync(file)) return file
    }
  } catch {
    // absent-ok: no projects folder means no transcript, and detectionRan then answers "not known"
    return null
  }
  return null
}

// why(invariant): three answers: true, detection ran in this session; false, tools it watches have finished and it left nothing; null, not known, which must never read as a fault.
// The state file being there is the proof, whatever it holds: only the hook writes it.
export function detectionRan({ configDir, stateDir, sessionId, now = Date.now(), readCalls = readToolCalls }) {
  if (!sessionId) return null
  if (existsSync(statePath(stateDir, sessionId))) return true
  const transcript = transcriptOf(configDir, sessionId)
  const calls = transcript ? readCalls(transcript, 0)?.calls : null
  if (!calls) return null
  const watched = calls.some((c) => HOOKED.has(c.toolName) && c.done && now - Date.parse(c.to) > SETTLE_MS)
  return watched ? false : null
}

export const NOT_RAN_MESSAGE =
  'Detection: switched on, but it has not run in this session, although tools have been used. Start a new session and check again. If this stays, your organisation may allow only its own hooks (allowManagedHooksOnly): an administrator can allow this plugin as well, see "When only managed hooks may run" in the plugin README.'

export function withDetectionRan(sources, ran) {
  if (ran === null || !sources?.known || !sources.detection?.effective) return sources
  return { ...sources, detection: { ...sources.detection, ran_this_session: ran, ...(ran ? {} : { message: NOT_RAN_MESSAGE }) } }
}

const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

// why(invariant): the session-start hook moves the helper to the plugin's new version folder after an update; where hooks are blocked it stays behind, and usage stops once the old folder goes.
export function helperReport(command, scriptsDir) {
  const helper = parseHelperCommand(command)
  if (!helper) return null
  if (!existsSync(helper.script)) {
    return {
      ok: false,
      message: `The program that signs this computer's usage is missing (${helper.script}), so usage cannot be sent. Run /tokenscope:setup again.`,
    }
  }
  const used = dirname(real(helper.scriptDir))
  const running = dirname(real(scriptsDir))
  if (used === running || dirname(used) !== dirname(running) || !newerVersion(basename(running), basename(used))) return null
  return {
    ok: false,
    message: `This computer still sends usage with TokenScope ${basename(used)}, while ${basename(running)} is installed. Usage arrives for now, but stops if the older version is removed. Run /tokenscope:setup again to move it.`,
  }
}
