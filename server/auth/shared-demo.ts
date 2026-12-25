import { createError } from 'h3'

// why(security): every visitor signs in as these rows, and a sign-in refuses a revoked or deactivated one until a reseed; only the demo middleware, absent from the public snapshot, lists them.
export function refuseDemoReaderChange(demoReaders: readonly string[] | undefined, email: string): void {
  if (!demoReaders?.includes(email.toLowerCase())) return
  throw createError({
    statusCode: 403,
    statusMessage: 'This is a shared demo: its own sign-ins keep their role, region and sessions.',
  })
}
