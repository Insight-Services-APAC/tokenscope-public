// why(invariant): registers no hooks, tools or permission handlers; any of them makes the runtime demand a permission grant
import { joinSession } from '@github/copilot-sdk/extension'
import { createUsageEmitter } from '../../scripts/copilot-usage.mjs'

const log = (msg) => process.stderr.write(`[tokenscope-usage] ${msg}\n`)
const emitter = createUsageEmitter({ log })

const session = await joinSession({})
emitter.attach(session.sessionId)
session.on((event) => {
  try {
    emitter.onEvent(event)
  } catch (err) {
    log(err?.message ?? String(err))
  }
})
process.once('SIGTERM', () => {
  emitter.close().finally(() => process.exit(0))
})
emitter.flush().catch(() => {})
