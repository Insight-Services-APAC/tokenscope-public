import { acquireWorkerDispatchLock } from './dispatch-lock'

const UNREGISTERED_HANDLE = 'db client has no registered URL'

export interface SourceRun {
  alone: boolean
  contended: boolean
}

export async function withProviderSource<T>(
  db: unknown,
  source: string,
  work: (run: SourceRun) => Promise<T>,
): Promise<T> {
  let unknownIsContended = false
  const lock = await acquireWorkerDispatchLock(
    db as Parameters<typeof acquireWorkerDispatchLock>[0],
    `provider-source:${source}`,
  ).catch((err: unknown) => {
    unknownIsContended = !(err instanceof Error && err.message.includes(UNREGISTERED_HANDLE))
    return null
  })
  try {
    return await work({
      alone: lock?.acquired === true,
      contended: lock ? lock.acquired === false : unknownIsContended,
    })
  } finally {
    if (lock) await lock.release()
  }
}
