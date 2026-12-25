// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BATCH_RECORDS,
  estimateUsd,
  parseImportArgs,
  planImport,
  resolveFolderBinding,
  runImport,
} from '../../../plugin/scripts/import.mjs'
import { foldRequests } from '../../../plugin/scripts/backfill.mjs'
import { BEARER, INSTANCE, makeDir, writeCredential } from './helpers/work-harness'

const ENV = { TOKENSCOPE_BEARER_ENDPOINT: BEARER }
const WINDOW = { from: '2026-11-14T00:00:00.000Z', to: '2026-12-15T10:00:00.000Z' }
const SESSION = '9a1e0000-0000-4000-8000-0000000000b1'

function line(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'assistant',
    sessionId: SESSION,
    requestId: 'req_1',
    timestamp: '2026-12-10T08:00:00.000Z',
    cwd: '/nowhere',
    message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 0 } },
    ...over,
  })
}

function world(files: Record<string, string[]>) {
  const root = mkdtempSync(join(tmpdir(), 'ts-import-root-'))
  for (const [name, lines] of Object.entries(files)) {
    const dir = join(root, 'proj')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), `${lines.join('\n')}\n`)
  }
  return root
}

function folder(tokenscope: string | null) {
  const dir = mkdtempSync(join(tmpdir(), 'ts-import-folder-'))
  if (tokenscope !== null) writeFileSync(join(dir, '.tokenscope'), tokenscope)
  return dir
}

function server(status: Record<string, unknown> = {}, post: (n: number) => Response = () => new Response(JSON.stringify({ records_new_rows: 1, usd_imported: '1.50' }), { status: 200 })) {
  const calls: Array<{ method: string; url: string; body: { records: unknown[]; final: boolean; import_id: string } }> = []
  const fetchImpl = (async (url: string, init: RequestInit & { body?: string }) => {
    const method = init.method ?? 'GET'
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null })
    if (method === 'GET') {
      return new Response(JSON.stringify({ tool: 'claude-code', window: WINDOW, complete: false, ...status }), { status: 200 })
    }
    return post(calls.filter((c) => c.method === 'POST').length)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

function setup() {
  const dir = makeDir('ts-import-state-')
  writeCredential(dir)
  return dir
}

describe('import.mjs arguments', () => {
  it('takes only --dry-run and --json, and refuses anything else', () => {
    expect(parseImportArgs(['--dry-run', '--json'])).toMatchObject({ dryRun: true, json: true })
    expect(() => parseImportArgs(['--all'])).toThrow(/unknown flag/)
  })
})

describe('foldRequests', () => {
  const rec = (over: Record<string, unknown>) => ({ ts: '2026-12-10T08:00:00.000Z', tsMs: Date.parse('2026-12-10T08:00:00.000Z'), model: 'm', requestId: 'r', claudeSessionId: 's', costUsd: null, cwd: null, tokens: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, ...over })

  it('folds the lines of one request into one record: first time, largest counts', () => {
    const { requests } = foldRequests([
      rec({ tsMs: 2000, ts: 'late', tokens: { input_tokens: 5, output_tokens: 9, cache_read_tokens: 0, cache_creation_tokens: 0 }, cwd: '/a' }),
      rec({ tsMs: 1000, ts: 'early', tokens: { input_tokens: 5, output_tokens: 2, cache_read_tokens: 7, cache_creation_tokens: 0 } }),
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ ts: 'early', cwd: '/a', tokens: { input_tokens: 5, output_tokens: 9, cache_read_tokens: 7 } })
  })

  it('leaves out a line with no request id or session id, and counts it', () => {
    const out = foldRequests([rec({ requestId: null }), rec({ claudeSessionId: null }), rec({})])
    expect(out.requests).toHaveLength(1)
    expect(out.noId).toBe(2)
  })
})

describe('resolveFolderBinding', () => {
  it('reads the folder .tokenscope as live emission does', () => {
    const b = resolveFolderBinding(folder('project:\n  code: IMP-A\n'))
    expect(b?.code).toBe('IMP-A')
    expect(b?.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('leaves a missing folder, an unbound folder and an unusable code untagged', () => {
    expect(resolveFolderBinding('/no/such/folder/ts-import')).toBeNull()
    expect(resolveFolderBinding(folder(null))).toBeNull()
    expect(resolveFolderBinding(folder('project:\n  code: "bad code!"\n'))).toBeNull()
    expect(resolveFolderBinding(null)).toBeNull()
    expect(resolveFolderBinding(join(folder('project:\n  code: IMP-A\n'), 'deleted-subfolder'))).toBeNull()
  })
})

describe('planImport', () => {
  it('sums sessions, tokens and an estimate per folder and per budget; sends the hash, never the folder', () => {
    const base = { ts: 't', tsMs: 1, model: 'claude-sonnet-4-6', costUsd: null, tokens: { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 } }
    const plan = planImport(
      [
        { ...base, requestId: 'a', claudeSessionId: 's1', cwd: '/x' },
        { ...base, requestId: 'b', claudeSessionId: 's2', cwd: '/x' },
        { ...base, requestId: 'c', claudeSessionId: 's3', cwd: '/y' },
      ],
      (cwd: string) => (cwd === '/x' ? { code: 'BUD', hash: 'h'.repeat(64) } : null),
    )
    expect(plan.budgets).toEqual([
      { budget: 'BUD', sessions: 2, requests: 2, tokens: 2_000_000, est_usd: 6 },
      { budget: '(untagged)', sessions: 1, requests: 1, tokens: 1_000_000, est_usd: 3 },
    ])
    expect(plan.wire[0]).toMatchObject({ project_code_hash: 'h'.repeat(64) })
    expect(plan.wire[2]).not.toHaveProperty('project_code_hash')
    expect(JSON.stringify(plan.wire)).not.toContain('/x')
  })

  it('leaves a model with no list price unpriced', () => {
    expect(estimateUsd('claude-unknown-9', { input_tokens: 1, output_tokens: 1, cache_read_tokens: 1, cache_creation_tokens: 1 })).toBeNull()
  })
})

describe('runImport', () => {
  it('a dry run reads the window from the server, keeps only the window, and posts nothing', async () => {
    const bound = folder('project:\n  code: IMP-A\n')
    const root = world({
      'a.jsonl': [
        line({ cwd: bound, requestId: 'r1' }),
        line({ cwd: bound, requestId: 'r1', timestamp: '2026-12-10T08:00:01.000Z' }),
        line({ cwd: bound, requestId: 'r2', timestamp: '2026-11-13T23:00:00.000Z' }),
        line({ cwd: bound, requestId: 'r3', timestamp: '2026-12-15T10:00:00.000Z' }),
        line({ cwd: '/gone', requestId: 'r4', timestamp: '2026-12-11T08:00:00.000Z' }),
      ],
    })
    const { fetchImpl, calls } = server()
    const r = await runImport(['--dry-run'], { env: ENV, dir: setup(), projectsRoot: root, fetchImpl })
    expect(r.code).toBe(0)
    expect(calls.map((c) => c.method)).toEqual(['GET'])
    expect(calls[0]!.url).toBe(`https://ts.example.com/api/v1/instances/${INSTANCE}/import`)
    expect(r.out).toMatchObject({ dry_run: true, requests: 2, budgets: [{ budget: 'IMP-A', requests: 1 }, { budget: '(untagged)', requests: 1 }] })
  })

  it("reads a subagent's transcript under its session folder, under the parent session", async () => {
    const root = world({ 'a.jsonl': [line({ requestId: 'r1' })] })
    const sub = join(root, 'proj', SESSION, 'subagents')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'agent-x.jsonl'), `${line({ requestId: 'r-sub', isSidechain: true })}\n`)
    const { fetchImpl } = server()
    const r = await runImport(['--dry-run'], { env: ENV, dir: setup(), projectsRoot: root, fetchImpl })
    expect(r.out).toMatchObject({ dry_run: true, requests: 2 })
  })

  it('posts in batches of the server limit under one import id, final on the last, and totals the replies', async () => {
    const lines = Array.from({ length: BATCH_RECORDS + 3 }, (_, i) => line({ requestId: `r${i}`, cwd: '/gone' }))
    const root = world({ 'a.jsonl': lines })
    const { fetchImpl, calls } = server()
    const r = await runImport([], { env: ENV, dir: setup(), projectsRoot: root, fetchImpl, newId: () => 'import-1' })
    const posts = calls.filter((c) => c.method === 'POST')
    expect(posts.map((p) => [p.body.records.length, p.body.final, p.body.import_id])).toEqual([
      [BATCH_RECORDS, false, 'import-1'],
      [3, true, 'import-1'],
    ])
    expect(r.code).toBe(0)
    expect(r.out.server).toMatchObject({ records_new_rows: 2, usd_imported: '3.00' })
  })

  it('refuses when the server says usage was already imported, sending nothing', async () => {
    const root = world({ 'a.jsonl': [line({})] })
    const { fetchImpl, calls } = server({ complete: true, completed_at: '2026-12-18T00:00:00Z' })
    const r = await runImport([], { env: ENV, dir: setup(), projectsRoot: root, fetchImpl })
    expect(r.code).toBe(2)
    expect(r.out.error).toMatch(/already imported/)
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
  })

  it('exits non-zero with the reason when a batch fails, and when the device is not set up', async () => {
    const root = world({ 'a.jsonl': [line({})] })
    const { fetchImpl } = server({}, () => new Response(JSON.stringify({ detail: 'nope' }), { status: 409 }))
    const failed = await runImport([], { env: ENV, dir: setup(), projectsRoot: root, fetchImpl })
    expect(failed.code).toBe(1)
    expect(failed.out.error).toMatch(/batch 1 failed \(http-409/)
    const unset = await runImport([], { env: {}, dir: setup(), projectsRoot: root, fetchImpl })
    expect(unset).toMatchObject({ code: 1, out: { ok: false } })
  })

  it('has nothing to import for an empty window', async () => {
    const root = world({ 'a.jsonl': [line({ timestamp: '2026-01-01T00:00:00.000Z' })] })
    const { fetchImpl, calls } = server()
    const r = await runImport([], { env: ENV, dir: setup(), projectsRoot: root, fetchImpl })
    expect(r.code).toBe(0)
    expect(r.out.note).toMatch(/nothing to import/)
    expect(calls.map((c) => c.method)).toEqual(['GET'])
  })
})
