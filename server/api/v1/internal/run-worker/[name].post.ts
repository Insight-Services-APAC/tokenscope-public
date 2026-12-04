import { createError, defineEventHandler, getRouterParam } from 'h3'
import { verifyInternalRequest } from '../../../../auth/internal-request'
import { getWorkerDb } from '../../../../db/worker-db'
import { dispatchWorker } from '../../../../workers/dispatch'
import { getWorker, listWorkerNames } from '../../../../workers/registry'
import { parseWorkerOpts } from '../../../../workers/run-worker-opts'

export default defineEventHandler(async (event) => {
  await verifyInternalRequest(event)

  const name = getRouterParam(event, 'name')
  if (!name) {
    throw createError({ statusCode: 400, statusMessage: 'Missing worker name' })
  }
  const entry = getWorker(name)
  if (!entry) {
    throw createError({
      statusCode: 404,
      statusMessage: `Unknown worker: ${name}. Known: ${listWorkerNames().join(', ')}`,
    })
  }

  const db = await getWorkerDb()

  const opts = await parseWorkerOpts(event)

  return dispatchWorker(db, entry, { ...opts, scheduled: true })
})
