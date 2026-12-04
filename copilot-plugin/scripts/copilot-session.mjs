#!/usr/bin/env node
// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/copilot-session.mjs. Re-generate with: npm run sync:copilot-plugin
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { isMainModule } from './is-main.mjs'
import { TOKENSCOPE_DIR } from './copilot-emit.mjs'

const DIRNAME = 'copilot-last-session'
const FRESH_MS = 2 * 60 * 60 * 1000
const SAFE_ID = /^[A-Za-z0-9-]{8,128}$/

function noteFile(cwd, stateDir) {
  let dir = resolve(cwd)
  try {
    dir = fs.realpathSync(dir)
  } catch {
    /* the folder as given */
  }
  return join(stateDir, DIRNAME, `${createHash('sha256').update(dir).digest('hex').slice(0, 16)}.json`)
}

export function recordLastSession(sessionId, cwd, stateDir = TOKENSCOPE_DIR, now = new Date()) {
  try {
    if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId)) return
    const file = noteFile(cwd, stateDir)
    fs.mkdirSync(join(stateDir, DIRNAME), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, `${JSON.stringify({ session_id: sessionId, at: now.toISOString() })}\n`, { mode: 0o600 })
  } catch {
    /* best-effort */
  }
}

export function lastSession(cwd = process.cwd(), stateDir = TOKENSCOPE_DIR, now = Date.now()) {
  try {
    const note = JSON.parse(fs.readFileSync(noteFile(cwd, stateDir), 'utf8'))
    const id = typeof note?.session_id === 'string' && SAFE_ID.test(note.session_id) ? note.session_id : null
    const at = Date.parse(note?.at ?? '')
    if (!id || !(at > now - FRESH_MS && at <= now + 5 * 60 * 1000)) return { session_id: null, reason: 'none-recent' }
    return { session_id: id, at: note.at }
  } catch {
    return { session_id: null, reason: 'none-yet' }
  }
}

if (isMainModule(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(lastSession())}\n`)
}
