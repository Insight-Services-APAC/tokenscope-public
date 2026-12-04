import { runPreflight } from './preflight'
import { reportRlsPostureAtBoot } from './preflight-rls'

runPreflight()
  .then(async (code) => {
    if (code === 0) await reportRlsPostureAtBoot()
    return code
  })
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('[preflight] unexpected error (non-fatal; continuing to migrations)', err)
    process.exit(0)
  })
