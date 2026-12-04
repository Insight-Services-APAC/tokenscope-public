import { readRawBody, type H3Event } from 'h3'
import { z } from 'zod'
import type { WorkerRunContext } from './registry'

// why(perf): a widened run reads each instance's whole window in one query inside one dispatch, so the batch is capped.
const MAX_WIDENED_BATCH = 50

const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .refine((s) => {
    const [y, m, d] = s.split('-').map(Number)
    const dt = new Date(Date.UTC(y!, m! - 1, d!))
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d
  }, 'not a real calendar date')

export const workerOptsSchema = z
  .object({
    deepRescan: z.boolean().optional(),
    lookbackDays: z.number().int().min(1).max(90).optional(),
    sessionIds: z.array(z.string().uuid()).min(1).max(500).optional(),
    apply: z.boolean().optional(),
    startingAt: isoDay.optional(),
    endingAt: isoDay.optional(),
    externalOrgId: z.string().min(1).optional(),
    retryFailed: z.boolean().optional(),
  })
  .strip()
  .superRefine((v, ctx) => {
    // why(perf): a widened window without a scope re-reads the whole fleet serially past the worker gateway ceiling while holding the single-flight lock.
    if (v.lookbackDays !== undefined && (v.sessionIds === undefined || v.sessionIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lookbackDays'],
        message: 'lookbackDays requires sessionIds — a widened read must be scoped to the instances being recovered',
      })
    }
    if (v.lookbackDays !== undefined && v.deepRescan !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deepRescan'],
        message: 'lookbackDays requires deepRescan:true — without it the per-instance watermark bounds the widened read to almost nothing',
      })
    }
    if (v.lookbackDays !== undefined && v.sessionIds && v.sessionIds.length > MAX_WIDENED_BATCH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sessionIds'],
        message: `a widened read (lookbackDays) is limited to ${MAX_WIDENED_BATCH} instances per run — split the recovery into batches`,
      })
    }
  })

// why(security): verifyInternalRequest already read and cached the signed body, so this read parses the signed bytes.
export async function parseWorkerOpts(event: H3Event): Promise<WorkerRunContext['opts']> {
  let raw: string | undefined
  try {
    raw = await readRawBody(event)
  } catch {
    return undefined
  }
  if (!raw || raw.trim() === '') return undefined
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return undefined
  }
  const parsed = workerOptsSchema.safeParse(json)
  if (!parsed.success) {
    console.warn(
      `[run-worker-opts] worker options were DROPPED (malformed) — the run will take its DEFAULT path, ignoring every option in the body: ${parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ')}`,
    )
    return undefined
  }
  return Object.keys(parsed.data).length > 0 ? parsed.data : undefined
}
