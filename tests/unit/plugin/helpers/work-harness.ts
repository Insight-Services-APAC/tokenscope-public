import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SAFE_GIT_FLAGS } from '../../../../plugin/scripts/trusted-git.mjs'

export const INSTANCE = '9a1e0000-0000-4000-8000-000000000001'
export const SESSION = '9a1e0000-0000-4000-8000-0000000000aa'
export const BEARER = `https://ts.example.com/api/v1/instances/${INSTANCE}/bearer`

export type GitFacts = {
  branch?: string
  remote?: string | null
  subject?: string
  sha?: string
  files?: string[]
}

export function makeDir(prefix = 'ts-work-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function writeCredential(dir: string, tool: 'claude-code' | 'copilot-cli' = 'claude-code'): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `oauth-access.${tool}.json`), JSON.stringify({ bearer_endpoint: BEARER, access_token: 'tok' }))
  if (tool === 'copilot-cli') {
    writeFileSync(join(dir, `config.${tool}.json`), JSON.stringify({ instance_id: INSTANCE, bearer_endpoint: BEARER }))
  }
}

export function writeSettings(
  dir: string,
  tool: 'claude-code' | 'copilot-cli',
  detection: { org_on: boolean; opted_out: boolean; effective: boolean },
): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `work-settings.${tool}.json`),
    JSON.stringify({
      instance: INSTANCE,
      checkedAt: new Date().toISOString(),
      assistant: { org_on: false, opted_out: false, effective: false },
      detection,
    }),
  )
}

export const ON = { org_on: true, opted_out: false, effective: true }
export const OFF = { org_on: false, opted_out: false, effective: false }

export function gitRunner(facts: GitFacts) {
  const calls: string[][] = []
  const run = (_bin: string, args: string[]) => {
    const a = args.slice(SAFE_GIT_FLAGS.length)
    calls.push(a)
    const key = a.join(' ')
    if (key === 'rev-parse --abbrev-ref HEAD') return `${facts.branch ?? 'main'}\n`
    if (key === 'config --get remote.origin.url') {
      if (facts.remote === null) throw new Error('no remote')
      return `${facts.remote ?? 'git@github.com:Org/Widgets.git'}\n`
    }
    if (key === 'rev-parse --show-toplevel') return '/work/some-folder\n'
    if (a[0] === 'log') return `${facts.sha ?? 'abc123'}\u0000${facts.subject ?? ''}\n`
    if (a[0] === 'diff-tree') return `${(facts.files ?? []).join('\n')}\n`
    throw new Error(`unexpected git ${key}`)
  }
  return { run, calls }
}

export const noGh = () => {
  throw new Error('gh not available')
}

export function okFetch(reply: Record<string, unknown> = { applied: true }) {
  const calls: Array<{ url: string; init: RequestInit & { body?: string } }> = []
  const fetchImpl = async (url: string, init: RequestInit & { body?: string }) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls }
}

export const bodies = (calls: Array<{ init: { body?: string } }>) => calls.map((c) => JSON.parse(c.init.body ?? 'null'))
