import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { WORK_RULES } from './work-rules.mjs'

const TAIL_BYTES = 256 * 1024
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,100}$/
const PATH_MAX = 300
const CALLS_MAX_BYTES = 16 * 1024 * 1024

// why(security): Claude Code's tool calls are read back from its transcript, from where the last read stopped, in the order they were issued; only each call's id, tool name, the command or file it named, whether it has finished and failed, where its line starts and when it was issued leave this function, never a prompt, a reply, a result or file content. Bookkeeping tools are dropped. The offset returned ends at the last complete line, so a line still being written is read next time; an offset past the end (the transcript was rewritten) moves to the end without reading.
export function readToolCalls(transcriptPath, offset = 0, rules = WORK_RULES) {
  if (typeof transcriptPath !== 'string' || !isAbsolute(transcriptPath) || transcriptPath.length > 1024) return null
  const from = Number.isSafeInteger(offset) && offset > 0 ? offset : 0
  let fd
  let text
  let size
  try {
    fd = openSync(transcriptPath, 'r')
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    size = st.size
    if (from > size) return { calls: [], offset: size, full: false }
    const len = Math.min(size - from, CALLS_MAX_BYTES)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, from)
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0) return { calls: [], offset: len === CALLS_MAX_BYTES ? from + len : from, full: len === CALLS_MAX_BYTES }
    text = buf.subarray(0, lastNl + 1).toString('utf8')
  } catch {
    // absent-ok: no transcript or an unreadable one means no call is seen this time
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // absent-ok: nothing to close
      }
    }
  }
  const shell = new Set(rules.shellTools)
  const edits = new Set(rules.editTools)
  const reads = new Set(rules.readTools)
  const quiet = new Set(rules.quietTools)
  const calls = []
  const failed = new Set()
  const done = new Map()
  let lineStart = from
  for (const line of text.split('\n')) {
    const at0 = lineStart
    lineStart += Buffer.byteLength(line, 'utf8') + 1
    if (!line || !(line.includes('"tool_use"') || line.includes('"tool_result"'))) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const content = entry?.message?.content
    if (!Array.isArray(content)) continue
    for (const b of content) {
      if (entry.type === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        done.set(b.tool_use_id, entry.timestamp)
        if (b.is_error === true) failed.add(b.tool_use_id)
      }
      if (entry.type !== 'assistant' || b?.type !== 'tool_use' || typeof b.name !== 'string' || typeof b.id !== 'string') continue
      if (!TOOL_USE_ID.test(b.id) || quiet.has(b.name)) continue
      const at = typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : undefined
      const input = b.input && typeof b.input === 'object' ? b.input : {}
      const named = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : typeof input.path === 'string' ? input.path : null
      const path = named ? named.slice(0, PATH_MAX) : null
      const line0 = at0
      if (shell.has(b.name)) {
        if (typeof input.command === 'string' && input.command) calls.push({ id: b.id, kind: 'command', toolName: b.name, command: input.command, path: null, from: at, line: line0 })
      } else if (edits.has(b.name)) calls.push({ id: b.id, kind: 'edit', toolName: b.name, command: null, path, from: at, line: line0 })
      else if (reads.has(b.name)) calls.push({ id: b.id, kind: 'read', toolName: b.name, command: null, path, from: at, line: line0 })
      else calls.push({ id: b.id, kind: 'other', toolName: b.name, command: null, path: null, from: at, line: line0 })
    }
  }
  for (const c of calls) {
    c.failed = failed.has(c.id)
    c.done = done.has(c.id)
    if (c.done) c.to = done.get(c.id)
  }
  return { calls, offset: from + Buffer.byteLength(text, 'utf8'), full: size - from > CALLS_MAX_BYTES }
}

// why(security): reads the last 256 KB of the transcript Claude Code names in the hook input, looks for ONE tool call by id and returns only its timestamp; no message, prompt or code leaves this function.
export function readIssuedAtMs(transcriptPath, toolUseId, now = Date.now()) {
  if (
    typeof transcriptPath !== 'string' ||
    !isAbsolute(transcriptPath) ||
    transcriptPath.length > 1024
  )
    return null
  if (typeof toolUseId !== 'string' || !TOOL_USE_ID.test(toolUseId)) return null
  let fd
  try {
    fd = openSync(transcriptPath, 'r')
    const st = fstatSync(fd)
    if (!st.isFile() || st.size === 0) return null
    const len = Math.min(st.size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, st.size - len)
    const lines = buf.toString('utf8').split('\n')
    // why(invariant): a read that starts mid-file begins inside a line, so its first fragment is never parsed.
    if (st.size > len) lines.shift()
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line || !line.includes(toolUseId)) continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      const content = entry?.type === 'assistant' ? entry?.message?.content : null
      if (
        !Array.isArray(content) ||
        !content.some((b) => b?.type === 'tool_use' && b?.id === toolUseId)
      )
        continue
      const ms = Date.parse(entry.timestamp)
      return Number.isFinite(ms) && ms <= now ? ms : null
    }
    return null
  } catch {
    // absent-ok: no transcript, no such call or an unreadable file means the caller uses the time it ran
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // absent-ok: nothing to close
      }
    }
  }
}
