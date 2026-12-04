// why(security): the product anchors on the passwd home, which HOME cannot move, so the copy replaces every script that would write the real ~/.tokenscope.
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MIGRATION_SIG = 'export function migrateStoredEndpoints(dir = trustedStateDir(), settingsEnv = null) {'
const SETTINGS_FILES_SIG = 'export function readSettingsFilesList(tool, dir) {'
const ISOLATED_FILES_SIG = 'export function readIsolatedSettingsFiles(tool, dir) {'

export function materialiseSandboxedPlugin(bundleSrc: string, dest: string): string {
  cpSync(bundleSrc, dest, { recursive: true })
  writeFileSync(
    join(dest, 'scripts', 'otel-headers-helper.sh'),
    `#!/bin/sh\necho '{"Authorization":"Bearer STUB"}'\nexit 0\n`,
    { mode: 0o755 },
  )
  const runtime = join(dest, 'scripts', 'plugin-runtime.mjs')
  const src = readFileSync(runtime, 'utf8')
  if (!src.includes(MIGRATION_SIG)) {
    throw new Error('migrateStoredEndpoints signature moved; update sandboxed-plugin.ts')
  }
  if (!src.includes(SETTINGS_FILES_SIG)) {
    throw new Error('readSettingsFilesList signature moved; update sandboxed-plugin.ts')
  }
  if (!src.includes(ISOLATED_FILES_SIG)) {
    throw new Error('readIsolatedSettingsFiles signature moved; update sandboxed-plugin.ts')
  }
  writeFileSync(
    runtime,
    src
      .replace(MIGRATION_SIG, `${MIGRATION_SIG}\n  return false // STUBBED by tests/unit/plugin/helpers/sandboxed-plugin.ts`)
      .replace(SETTINGS_FILES_SIG, `${SETTINGS_FILES_SIG}\n  return [] // STUBBED by tests/unit/plugin/helpers/sandboxed-plugin.ts`)
      .replace(ISOLATED_FILES_SIG, `${ISOLATED_FILES_SIG}\n  return [] // STUBBED by tests/unit/plugin/helpers/sandboxed-plugin.ts`),
  )
  return join(dest, 'hooks', 'session-start.mjs')
}
