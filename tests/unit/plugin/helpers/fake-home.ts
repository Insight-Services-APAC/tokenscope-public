import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const PRELOAD = [
  "import os from 'node:os'",
  "import { syncBuiltinESMExports } from 'node:module'",
  "if (!process.env.TS_TEST_REAL_HOME) throw new Error('fake-home preload: TS_TEST_REAL_HOME is not set')",
  'const real = os.userInfo',
  'os.userInfo = (...a) => ({ ...real(...a), homedir: process.env.TS_TEST_REAL_HOME })',
  'syncBuiltinESMExports()',
].join('\n')

export function writeFakeHomePreload(dir: string): string {
  const path = join(dir, 'fake-home-preload.mjs')
  writeFileSync(path, PRELOAD)
  return path
}

export function fakeHomeNode(preload: string, home: string): { args: string[]; env: Record<string, string> } {
  return {
    args: ['--import', pathToFileURL(preload).href],
    env: { HOME: home, TS_TEST_REAL_HOME: home },
  }
}

export function realIsolatedIndex(realHome: string): string | null {
  const p = join(realHome, '.tokenscope', 'isolated-settings-files.claude-code.json')
  return existsSync(p) ? readFileSync(p, 'utf8') : null
}
