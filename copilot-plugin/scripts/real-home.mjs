// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/real-home.mjs. Re-generate with: npm run sync:copilot-plugin
import { homedir, userInfo } from 'node:os'

// why(security): prefer os.userInfo().homedir so a leaked HOME cannot move where credentials are written; if that lookup fails, warn and fall back to HOME.
export function realHome() {
  try {
    const h = userInfo().homedir
    if (h) return h
  } catch {
    /* fall through to the last-resort branch below */
  }
  try {
    process.stderr.write(
      '[tokenscope] WARN: os.userInfo() unavailable; state dir falls back to HOME (leak-susceptible). Set TOKENSCOPE_STATE_DIR to pin it.\n',
    )
  } catch {
    /* best effort */
  }
  return homedir()
}
