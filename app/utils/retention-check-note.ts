export interface RetentionCheckResult {
  verdicts?: unknown[]
  eligible?: string[]
  refused?: string | null
  skipped?: boolean | unknown[]
  reason?: string
}

export interface RetentionCheckNote {
  ok: boolean
  text: string
}

export function retentionCheckNote(r: RetentionCheckResult): RetentionCheckNote {
  // why(invariant): the dispatcher marks a skipped run with skipped: true; the archiver's own skipped is a per-month array, which is truthy even when empty
  if (r.skipped === true) {
    return { ok: false, text: `Not checked: the worker is ${r.reason === 'disabled-by-admin' ? 'turned off above' : 'not available'}.` }
  }
  if (r.refused === 'retention-too-short') {
    return { ok: false, text: 'Not checked: the retention window is shorter than 12 months.' }
  }
  const checked = r.verdicts?.length ?? 0
  const eligible = r.eligible?.length ?? 0
  return {
    ok: true,
    text:
      `Checked ${checked} of ${eligible} ${eligible === 1 ? 'month' : 'months'}. Nothing was retired.` +
      (checked < eligible ? ' Check again for the rest: each check takes the months checked longest ago.' : ''),
  }
}

export function retentionCheckStarted(): RetentionCheckNote {
  return { ok: true, text: 'Checking now. The months below update as each is recorded; it carries on if you leave the page.' }
}

export function retentionCheckFailed(statusCode: number | undefined): RetentionCheckNote {
  if (statusCode === 409) return { ok: true, text: 'The archiver is already running (a check, or its monthly run). Refresh in a minute.' }
  if (statusCode === 504) {
    return { ok: false, text: 'The check is taking longer than the page can wait. It carries on; reload in a minute to see the result.' }
  }
  if (statusCode === 502 || statusCode === 503 || statusCode === undefined) {
    return { ok: false, text: 'The check may not have started. Reload in a minute: if no month changed, press it again.' }
  }
  return { ok: false, text: 'The check could not start. Refresh the page and try again.' }
}

export function retentionCheckWindowOver(): RetentionCheckNote {
  return { ok: true, text: 'The check has had its time. The months below show what it recorded; check again for any not checked yet.' }
}

export interface RetentionLastRun {
  id: string
  status: string
  result: unknown
}

export function retentionCheckOutcome(startedRunId: string | null, last: RetentionLastRun | null | undefined): RetentionCheckNote | null {
  if (!startedRunId || !last || last.id !== startedRunId || last.status === 'running') return null
  if (last.status === 'success') return retentionCheckNote((last.result ?? {}) as RetentionCheckResult)
  if (last.status === 'skipped') return retentionCheckNote({ skipped: true, reason: (last.result as { reason?: string } | null)?.reason })
  return { ok: false, text: 'The check stopped with an error. Its run is in the list of runs above; check again to retry.' }
}
