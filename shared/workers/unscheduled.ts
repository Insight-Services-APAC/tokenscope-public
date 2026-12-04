export const UNSCHEDULED_WORKERS: Record<string, string> = Object.assign(Object.create(null), {
  'archive-ledger':
    'Off. Old usage records are not archived; this is not available yet.',
})

export function isWorkerScheduled(name: string): boolean {
  return !Object.hasOwn(UNSCHEDULED_WORKERS, name)
}

export function unscheduledReason(name: string): string | null {
  return Object.hasOwn(UNSCHEDULED_WORKERS, name) ? UNSCHEDULED_WORKERS[name]! : null
}

export const UNSCHEDULED_FALLBACK_SENTENCE = 'Off. This worker does not run on a schedule.'

// why(invariant): the row shows this sentence verbatim, so it must be plain words an admin can read.
export function unscheduledSentenceProblem(sentence: string | null | undefined): string | null {
  const s = (sentence ?? '').trim()
  if (s.length < 20) return 'no sentence'
  if (!/^Off\. .*\.$/.test(s)) return 'must start with "Off." and end with a full stop'
  if (/[A-Z]{2,}_[A-Z_]+|—|§|\bissue\b|#\d|\bno-op\b|\bcron\b|\bv_\w+/i.test(s)) return 'developer text'
  return null
}
