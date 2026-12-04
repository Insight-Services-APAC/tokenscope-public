#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from '../scripts/is-main.mjs'
import * as fs from 'node:fs'
import { enrollIfNeeded, stateDir } from '../scripts/enroll.mjs'

const __dir = dirname(fileURLToPath(import.meta.url))
const action = process.argv[2] ?? 'start'

const forwarderPath = resolve(__dir, '..', 'scripts', 'copilot-forwarder.mjs')

export function resolveProjectDir() {
  const fromEnv = (process.env.COPILOT_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || '').trim()
  return fromEnv || process.cwd()
}

function spawnForwarder() {
  const tokenscopeDir = stateDir()
  try { fs.mkdirSync(tokenscopeDir, { recursive: true }) } catch { /* pre-exists */ }
  const logFd = fs.openSync(join(tokenscopeDir, 'forwarder.log'), 'a')

  const child = spawn(process.execPath, [forwarderPath, 'start'], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env },
    cwd: resolveProjectDir(),
  })
  child.unref()
  fs.closeSync(logFd)
}

const isDirectRun = isMainModule(import.meta.url)

if (isDirectRun && (action === 'start' || action === '--start')) {
  enrollIfNeeded()
    .catch(() => {
      /* fail-open: never break session start over enrolment */
    })
    .finally(() => {
      try {
        spawnForwarder()
      } finally {
        process.exit(0)
      }
    })
} else if (isDirectRun) {
  const result = spawnSync(process.execPath, [forwarderPath, 'stop'], {
    stdio: 'inherit',
    env: { ...process.env },
    cwd: resolveProjectDir(),
  })
  process.exit(result.status ?? 0)
}

