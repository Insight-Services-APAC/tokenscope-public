#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { installStatusLine, removeStatusLine } from './env-builder.mjs'
import { casWriteFile, resolveScriptsDir } from './plugin-runtime.mjs'
import { claudeSettingsPath } from './claude-config-dir.mjs'

const arg = (process.argv[2] || '').trim().toLowerCase()
const settingsPath = claudeSettingsPath({ home: homedir() })
// why(security): this path becomes a statusLine command in settings.json, so CLAUDE_PLUGIN_ROOT must stay confined.
const scriptsDir = resolveScriptsDir()
const statuslinePath = join(scriptsDir, 'statusline.mjs')

let settings = {}
if (existsSync(settingsPath)) {
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  } catch {
    console.error(
      `[tokenscope] Existing ${settingsPath} is not valid JSON — refusing to touch it. Fix or move it, then re-run.`,
    )
    process.exit(1)
  }
}
const hasOurs =
  settings.statusLine &&
  typeof settings.statusLine === 'object' &&
  typeof settings.statusLine.command === 'string' &&
  settings.statusLine.command.includes('statusline.mjs')

function save(apply) {
  let result
  try {
    result = casWriteFile(settingsPath, (raw) => {
      let current
      try {
        current = raw === null ? {} : JSON.parse(raw)
      } catch {
        console.error(
          `[tokenscope] ${settingsPath} is not valid JSON — refusing to touch it. Fix or move it, then re-run.`,
        )
        process.exit(1)
      }
      const next = apply(current)
      return next === null ? null : JSON.stringify(next, null, 2) + '\n'
    })
  } catch (err) {
    console.error(
      `[tokenscope] could not update ${settingsPath} (${err?.code ?? 'error'}) — not touching it. Fix its permissions, then re-run.`,
    )
    process.exit(1)
  }
  if (result.reason === 'contended') {
    console.error(
      `[tokenscope] ${settingsPath} kept changing while this command ran — not overwriting it. Re-run the toggle.`,
    )
    process.exit(1)
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n')
}

if (arg === 'off') {
  const { removed } = removeStatusLine(settings)
  if (removed) save((current) => removeStatusLine(current).settings)
  emit({
    action: 'off',
    changed: removed,
    message: removed
      ? 'TokenScope status line turned OFF.'
      : 'No TokenScope status line was set (left any custom one untouched).',
  })
} else if (arg === 'on') {
  const replacedCustom = Boolean(settings.statusLine) && !hasOurs
  save((current) => installStatusLine(current, statuslinePath, { force: true }).settings)
  emit({
    action: 'on',
    changed: true,
    replacedCustom,
    message: replacedCustom
      ? 'TokenScope status line turned ON (replaced your previous custom status line).'
      : 'TokenScope status line turned ON (emission health + session id).',
  })
} else {
  emit({
    action: 'status',
    enabled: Boolean(hasOurs),
    hasCustom: Boolean(settings.statusLine) && !hasOurs,
    message: hasOurs
      ? 'TokenScope status line is ON.'
      : settings.statusLine
        ? 'A custom (non-TokenScope) status line is set. Run `/tokenscope:statusline on` to replace it.'
        : 'TokenScope status line is OFF. Run `/tokenscope:statusline on` to enable it.',
  })
}
