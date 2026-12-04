import { describe, it, expect, vi } from 'vitest'
import { createEvent } from 'h3'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { parseWorkerOpts } from '../../../server/workers/run-worker-opts'

function makeEvent(body: string | undefined) {
  const socket = new Socket()
  const req = new IncomingMessage(socket)
  req.method = 'POST'
  req.url = '/api/v1/internal/run-worker/azure-monitor-read'
  const res = new ServerResponse(req)
  const event = createEvent(req, res)
  if (body !== undefined) {
    ;(event as unknown as { _requestBody?: Buffer })._requestBody = Buffer.from(body, 'utf8')
    Object.defineProperty(event.node.req, 'rawBody', {
      value: Buffer.from(body, 'utf8'),
      writable: true,
    })
  }
  return event
}

describe('parseWorkerOpts', () => {
  it('parses {deepRescan:true} → { deepRescan: true } (operator forces a deep-rescan)', async () => {
    const opts = await parseWorkerOpts(makeEvent('{"deepRescan":true}'))
    expect(opts).toEqual({ deepRescan: true })
  })

  it('parses {deepRescan:false} → { deepRescan: false } (explicit off is honoured, not dropped)', async () => {
    const opts = await parseWorkerOpts(makeEvent('{"deepRescan":false}'))
    expect(opts).toEqual({ deepRescan: false })
  })

  it('an empty {} body → undefined (no opts → worker takes its auto path)', async () => {
    const opts = await parseWorkerOpts(makeEvent('{}'))
    expect(opts).toBeUndefined()
  })

  it('an empty-string body → undefined', async () => {
    const opts = await parseWorkerOpts(makeEvent(''))
    expect(opts).toBeUndefined()
  })

  it('a whitespace-only body → undefined', async () => {
    const opts = await parseWorkerOpts(makeEvent('   \n  '))
    expect(opts).toBeUndefined()
  })

  it('an absent body → undefined (no throw)', async () => {
    const opts = await parseWorkerOpts(makeEvent(undefined))
    expect(opts).toBeUndefined()
  })

  it('a non-JSON body → undefined, never throws', async () => {
    await expect(parseWorkerOpts(makeEvent('not json at all'))).resolves.toBeUndefined()
  })

  it('a JSON array (wrong shape) → undefined, never throws', async () => {
    await expect(parseWorkerOpts(makeEvent('[1,2,3]'))).resolves.toBeUndefined()
  })

  it('a wrong-typed deepRescan (string) → undefined (schema rejects, fail-soft)', async () => {
    await expect(parseWorkerOpts(makeEvent('{"deepRescan":"yes"}'))).resolves.toBeUndefined()
  })

  it('unknown keys are stripped; deepRescan is preserved', async () => {
    const opts = await parseWorkerOpts(makeEvent('{"deepRescan":true,"nope":123,"x":"y"}'))
    expect(opts).toEqual({ deepRescan: true })
  })

  it('a body with ONLY unknown keys → undefined (nothing honoured → auto path)', async () => {
    const opts = await parseWorkerOpts(makeEvent('{"nope":123}'))
    expect(opts).toBeUndefined()
  })
})

describe('parseWorkerOpts — startingAt / endingAt (#142 window override)', () => {
  it('a valid YYYY-MM-DD pair is kept verbatim', async () => {
    const opts = await parseWorkerOpts(makeEvent('{"startingAt":"2026-01-01","endingAt":"2026-06-30"}'))
    expect(opts).toEqual({ startingAt: '2026-01-01', endingAt: '2026-06-30' })
  })

  it('a lone startingAt is kept by the PARSER (the registry enforces the pair)', async () => {
    const opts = await parseWorkerOpts(makeEvent('{"startingAt":"2026-01-01"}'))
    expect(opts).toEqual({ startingAt: '2026-01-01' })
  })

  it('a non-YYYY-MM-DD startingAt → undefined (whole opts rejected, fail-soft)', async () => {
    await expect(parseWorkerOpts(makeEvent('{"startingAt":"2026-1-1","endingAt":"2026-06-30"}'))).resolves.toBeUndefined()
  })

  it('a shape-valid but CALENDAR-INVALID date (2026-13-40) → undefined — the .refine() catches it before Postgres ::date would', async () => {
    await expect(parseWorkerOpts(makeEvent('{"startingAt":"2026-13-40","endingAt":"2026-12-31"}'))).resolves.toBeUndefined()
  })

  it('a real-month impossible day (2026-02-30) → undefined (fail-soft, auto window)', async () => {
    await expect(parseWorkerOpts(makeEvent('{"startingAt":"2026-02-01","endingAt":"2026-02-30"}'))).resolves.toBeUndefined()
  })

  it('an RFC-3339 timestamp (not a bare date) → undefined — the regex is anchored', async () => {
    await expect(
      parseWorkerOpts(makeEvent('{"startingAt":"2026-01-01T00:00:00Z","endingAt":"2026-06-30"}')),
    ).resolves.toBeUndefined()
  })

  it('a US-style date → undefined', async () => {
    await expect(parseWorkerOpts(makeEvent('{"startingAt":"01-01-2026","endingAt":"2026-06-30"}'))).resolves.toBeUndefined()
  })

  it('a non-string endingAt (number) → undefined', async () => {
    await expect(parseWorkerOpts(makeEvent('{"startingAt":"2026-01-01","endingAt":20260630}'))).resolves.toBeUndefined()
  })

  it('the window pair coexists with other opts; unknown keys still stripped', async () => {
    const opts = await parseWorkerOpts(
      makeEvent('{"startingAt":"2026-01-01","endingAt":"2026-01-31","deepRescan":true,"nope":1}'),
    )
    expect(opts).toEqual({ startingAt: '2026-01-01', endingAt: '2026-01-31', deepRescan: true })
  })
})

describe('parseWorkerOpts — externalOrgId (#142 org scoping)', () => {
  it('a non-empty externalOrgId is kept verbatim', async () => {
    const opts = await parseWorkerOpts(makeEvent('{"externalOrgId":"org-acme"}'))
    expect(opts).toEqual({ externalOrgId: 'org-acme' })
  })

  it('an EMPTY-string externalOrgId → undefined (min(1) rejects; fail-soft, never 500)', async () => {
    await expect(parseWorkerOpts(makeEvent('{"externalOrgId":""}'))).resolves.toBeUndefined()
  })

  it('a non-string externalOrgId (number) → undefined', async () => {
    await expect(parseWorkerOpts(makeEvent('{"externalOrgId":42}'))).resolves.toBeUndefined()
  })

  it('externalOrgId coexists with a window pair (the recommended scoped re-pull shape)', async () => {
    const opts = await parseWorkerOpts(
      makeEvent('{"startingAt":"2026-01-01","endingAt":"2026-06-30","externalOrgId":"org-acme"}'),
    )
    expect(opts).toEqual({ startingAt: '2026-01-01', endingAt: '2026-06-30', externalOrgId: 'org-acme' })
  })
})

describe('parseWorkerOpts — joiner recovery options', () => {
  const ID_A = '11111111-1111-4111-8111-111111111111'
  const ID_B = '22222222-2222-4222-8222-222222222222'

  it('accepts the documented recovery body (all three options together)', async () => {
    const opts = await parseWorkerOpts(
      makeEvent(`{"sessionIds":["${ID_A}","${ID_B}"],"lookbackDays":90,"deepRescan":true}`),
    )
    expect(opts).toEqual({ sessionIds: [ID_A, ID_B], lookbackDays: 90, deepRescan: true })
  })

  it('REJECTS lookbackDays without sessionIds — an unscoped widened read is a self-DoS', async () => {
    await expect(parseWorkerOpts(makeEvent('{"lookbackDays":90,"deepRescan":true}'))).resolves.toBeUndefined()
  })

  it('REJECTS a widened read without deepRescan — the watermark would silently gut it', async () => {
    await expect(
      parseWorkerOpts(makeEvent(`{"sessionIds":["${ID_A}"],"lookbackDays":90}`)),
    ).resolves.toBeUndefined()
  })

  it('sessionIds alone is fine (scope without widening)', async () => {
    const opts = await parseWorkerOpts(makeEvent(`{"sessionIds":["${ID_A}"]}`))
    expect(opts).toEqual({ sessionIds: [ID_A] })
  })

  it('a STRING lookbackDays is rejected — the shell-template mistake that silently downgrades a recovery', async () => {
    await expect(parseWorkerOpts(makeEvent(`{"sessionIds":["${ID_A}"],"lookbackDays":"90"}`))).resolves.toBeUndefined()
  })

  it('lookbackDays out of range or fractional is rejected (bounded by reader retention)', async () => {
    for (const bad of ['0', '-1', '91', '7.5']) {
      await expect(
        parseWorkerOpts(makeEvent(`{"sessionIds":["${ID_A}"],"lookbackDays":${bad}}`)),
      ).resolves.toBeUndefined()
    }
  })

  it('a non-uuid instance id is rejected (ids are interpolated downstream)', async () => {
    await expect(parseWorkerOpts(makeEvent('{"sessionIds":["not-a-uuid"]}'))).resolves.toBeUndefined()
    await expect(parseWorkerOpts(makeEvent(`{"sessionIds":[" ${ID_A} "]}`))).resolves.toBeUndefined()
  })

  it('an empty or oversized sessionIds array is rejected', async () => {
    await expect(parseWorkerOpts(makeEvent('{"sessionIds":[]}'))).resolves.toBeUndefined()
    const many = Array.from({ length: 501 }, () => ID_A)
    await expect(parseWorkerOpts(makeEvent(JSON.stringify({ sessionIds: many })))).resolves.toBeUndefined()
  })

  it('WARNS when a malformed known option drops the whole body (silent downgrade is the trap)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await parseWorkerOpts(makeEvent(`{"sessionIds":["${ID_A}"],"lookbackDays":"90"}`))
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toMatch(/DROPPED/)
    } finally {
      warn.mockRestore()
    }
  })

  it('does NOT warn for an unknown key (stripped by design — forward compatibility)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const opts = await parseWorkerOpts(makeEvent('{"someFutureOption":true,"deepRescan":true}'))
      expect(opts).toEqual({ deepRescan: true })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('parseWorkerOpts — widened recovery batch cap', () => {
  const ID = '11111111-1111-4111-8111-111111111111'
  const ids = (n: number) => Array.from({ length: n }, () => ID)

  it('accepts a widened run at the batch cap (50)', async () => {
    const opts = await parseWorkerOpts(makeEvent(JSON.stringify({ sessionIds: ids(50), lookbackDays: 90, deepRescan: true })))
    expect(opts?.lookbackDays).toBe(90)
    expect(opts?.sessionIds).toHaveLength(50)
  })

  it('REJECTS a widened run above the batch cap — scoping alone does not bound the cost', async () => {
    await expect(
      parseWorkerOpts(makeEvent(JSON.stringify({ sessionIds: ids(51), lookbackDays: 90, deepRescan: true }))),
    ).resolves.toBeUndefined()
  })

  it('an UNWIDENED scoped run keeps the larger cap (no widened window, no per-instance blowup)', async () => {
    const opts = await parseWorkerOpts(makeEvent(JSON.stringify({ sessionIds: ids(200) })))
    expect(opts?.sessionIds).toHaveLength(200)
  })
})

describe('parseWorkerOpts — rejection diagnostics name the offending field', () => {
  const ID = '11111111-1111-4111-8111-111111111111'
  const ids = (n: number) => Array.from({ length: n }, () => ID)

  async function warnFor(body: string): Promise<string> {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await parseWorkerOpts(makeEvent(body))
      return warn.mock.calls.map((c) => String(c[0])).join('\n')
    } finally {
      warn.mockRestore()
    }
  }

  it('says lookbackDays needs sessionIds, naming the field via the issue PATH', async () => {
    const out = await warnFor('{"lookbackDays":90}')
    expect(out).toMatch(/lookbackDays: lookbackDays requires sessionIds/)
  })

  it('says a widened batch is too large, naming sessionIds and the cap', async () => {
    const out = await warnFor(JSON.stringify({ sessionIds: ids(51), lookbackDays: 90, deepRescan: true }))
    expect(out).toMatch(/sessionIds/)
    expect(out).toMatch(/limited to 50 instances/)
  })

  it('formats each issue as "path: message" so multiple faults are all legible', async () => {
    const out = await warnFor('{"lookbackDays":"90","startingAt":"nope"}')
    expect(out).toMatch(/lookbackDays: /)
    expect(out).toMatch(/startingAt: /)
  })
})
