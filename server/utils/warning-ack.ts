import { createError } from 'h3'

// why(invariant): an override is saved, and audited as seen, only when the request carries the exact warning the person was shown; otherwise nothing is written and the current warning comes back.
export function requireWarningAck(warning: string | null, acknowledged: string | undefined): void {
  if (warning === null || acknowledged === warning) return
  throw createError({
    statusCode: 409,
    statusMessage: 'Read the warning and confirm to go ahead.',
    data: {
      type: 'https://tokenscope.example.com/errors/warning-not-acknowledged',
      title: 'Confirm the warning',
      status: 409,
      detail: warning,
      warning,
    },
  })
}
