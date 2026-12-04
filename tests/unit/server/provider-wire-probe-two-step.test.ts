// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { liveFromTwoStep, PROBE_NDJSON_LINE_LIMIT } from '../../../server/diagnostics/provider-wire-probe'
import type { RawUserDailyCreditsPage } from '../../../server/reconciliation/adapters/github-client'

const SIGNED = 'https://objects.example.net/copilot/users-1-day.ndjson?sig=SIGNATURE_XYZ&exp=1799999999'
const DAY = '2026-07-30'

const record = (login: string, extra: Record<string, unknown> = {}) => ({
  user_login: login,
  user_id: 1,
  day: DAY,
  ai_credits_used: 12.5,
  ...extra,
})

function page(over: Partial<RawUserDailyCreditsPage> = {}): RawUserDailyCreditsPage {
  return {
    path: '/enterprises/ws-ent/copilot/metrics/reports/users-1-day',
    params: [['day', DAY]],
    envelope: { ok: true, status: 200, body: { download_links: [SIGNED], report_day: DAY } },
    ndjson: {
      linksAvailable: 1,
      linksRead: 1,
      lineLimit: PROBE_NDJSON_LINE_LIMIT,
      linesRead: 2,
      linesCapped: false,
      linesUnparseable: 0,
      records: [record('alice', { ai_adoption_phase: 'power' }), record('bob')],
      error: null,
    },
    ...over,
  }
}

const run = (over?: Partial<RawUserDailyCreditsPage>) =>
  liveFromTwoStep('github-user-daily-credits', 'ws-ent', page(over), DAY, 11)

describe('liveFromTwoStep — the signed links never reach the report', () => {
  it('withholds every download_links value while still reporting the path', () => {
    const r = run()
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return

    const json = JSON.stringify(r)
    expect(json).not.toContain('SIGNATURE_XYZ')
    expect(json).not.toContain(SIGNED)
    expect(json).not.toContain('objects.example.net')

    const links = r.summary.paths.find((p) => p.path === 'download_links[]')
    expect(links).toBeDefined()
    expect(links!.present).toBe(1)
    expect(links!.distinctValues).toBeUndefined()
    expect(links!.valuesWithheld).toBe('denylisted-key')
  })

  it('withholds a link that no value-shape rule would catch', () => {
    const short = 'r/9f2c'
    const r = run({
      envelope: { ok: true, status: 200, body: { download_links: [short], report_day: DAY } },
    })
    expect(JSON.stringify(r)).not.toContain(short)
  })

  it('reports the identity fields on a record as paths only, never as values', () => {
    const r = run()
    if (r.status !== 'ok') return
    const json = JSON.stringify(r)
    expect(json).not.toContain('alice')
    expect(json).not.toContain('bob')
    const login = r.summary.paths.find((p) => p.path === 'ndjson_records[].user_login')!
    expect(login.present).toBe(2)
    expect(login.valuesWithheld).toBe('denylisted-key')
  })
})

describe('liveFromTwoStep — both stages on one surface', () => {
  it('describes the envelope AND the records, and counts records as the items', () => {
    const r = run()
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return
    const paths = r.summary.paths.map((p) => p.path)
    expect(paths).toContain('download_links')
    expect(paths).toContain('report_day')
    expect(paths).toContain('ndjson_records[].ai_credits_used')
    expect(r.summary.itemsPath).toBe('ndjson_records[]')
    expect(r.summary.itemCount).toBe(2)
  })

  it('reports a record field our schema never declared as UNDECLARED', () => {
    const r = run()
    if (r.status !== 'ok') return
    expect(r.undeclared.kind).toBe('undeclared-by-schema')
    expect(r.undeclared.paths).toContain('ndjson_records[].ai_adoption_phase')
    expect(r.undeclared.paths).not.toContain('ndjson_records[].user_login')
  })

  it('states the bound it applied instead of letting a sample read as a census', () => {
    const r = run({
      ndjson: { ...page().ndjson!, linksAvailable: 4, linksRead: 1, linesRead: 300, linesCapped: true, linesUnparseable: 2 },
    })
    if (r.status !== 'ok') return
    expect(r.fetchBound).toMatchObject({
      linksAvailable: 4,
      linksRead: 1,
      linesRead: 300,
      linesCapped: true,
      linesUnparseable: 2,
    })
  })
})

describe('liveFromTwoStep — a failure at either step is an error, not an empty success', () => {
  it('reports a failed envelope with the provider text and no records', () => {
    const r = run({
      envelope: { ok: false, status: 403, bodyText: 'Resource not accessible by integration', truncated: false },
      ndjson: null,
    })
    expect(r.status).toBe('errored')
    if (r.status !== 'errored') return
    expect(r.error.status).toBe(403)
    expect(r.error.bodyText).toContain('Resource not accessible by integration')
  })

  it('reports a failed NDJSON download as an error, naming which step failed', () => {
    const r = run({
      ndjson: {
        ...page().ndjson!,
        linksRead: 0,
        records: [],
        error: { ok: false, status: 403, bodyText: 'AuthenticationFailed', truncated: false },
      },
    })
    expect(r.status).toBe('errored')
    if (r.status !== 'errored') return
    expect(r.error.status).toBe(403)
    expect(r.error.bodyText).toContain('AuthenticationFailed')
    expect(r.error.bodyText).toContain('envelope read OK')
  })

  it('reports a 200 whose envelope is not a JSON object as an error, not as an empty shape', () => {
    const r = run({ envelope: { ok: true, status: 200, body: [] }, ndjson: null })
    expect(r.status).toBe('errored')
    if (r.status !== 'errored') return
    expect(r.error.bodyText).toContain('not a JSON object')
    expect(r.error.bodyText).toContain('array')
  })
})
