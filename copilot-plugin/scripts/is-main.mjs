// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/is-main.mjs. Re-generate with: npm run sync:copilot-plugin
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false
  const self = fileURLToPath(metaUrl)
  if (self === argv1) return true
  try {
    return realpathSync(self) === realpathSync(argv1)
  } catch {
    return false
  }
}
