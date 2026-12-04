// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, statSync } from 'node:fs'
import { resolve, relative } from 'node:path'

const ROOT = resolve(__dirname, '../../..')

function bootEntrypoints(): string[] {
  const sh = readFileSync(resolve(ROOT, 'entrypoint.sh'), 'utf8')
  const found = [...sh.matchAll(/tsx\s+([\w./-]+\.ts)/g)].map((m) => m[1]!)
  return [...new Set(found)]
}

function bootClosure(entries: string[]): string[] {
  const seen = new Set<string>()
  const queue = [...entries]
  while (queue.length) {
    const rel = queue.shift()!
    if (seen.has(rel)) continue
    seen.add(rel)
    let src: string
    try {
      src = readFileSync(resolve(ROOT, rel), 'utf8')
    } catch {
      continue
    }
    for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const spec = m[1]!
      const base = resolve(resolve(ROOT, rel), '..', spec)
      for (const cand of [`${base}.ts`, `${base}/index.ts`, base]) {
        try {
          if (statSync(cand).isFile()) {
            queue.push(relative(ROOT, cand))
            break
          }
        } catch {
          /* not this candidate */
        }
      }
    }
  }
  return [...seen]
}

const ABSENT_AT_RUNTIME = /(^|['"(\s])(\.\.\/)+(server|shared)\//

describe('boot-path code does not import from directories absent at runtime', () => {
  const entries = bootEntrypoints()
  const closure = bootClosure(entries)

  it('derives the boot set from entrypoint.sh (guards against matching nothing)', () => {
    expect(entries).toContain('drizzle/migrate.ts')
    expect(entries).toContain('drizzle/provision-app-role.ts')
    expect(entries).toContain('drizzle/assert-runtime-rls-safe.ts')
    expect(entries).toContain('scripts/preflight-run.ts')
    expect(closure.length).toBeGreaterThanOrEqual(entries.length)
  })

  it('confirms the Dockerfile still omits server/ and shared/ — the premise of this guard', () => {
    const dockerfile = readFileSync(resolve(ROOT, 'Dockerfile'), 'utf8')
    const runtimeCopies = dockerfile
      .split('\n')
      .filter((l) => /^COPY --from=build/.test(l))
      .join('\n')
    expect(runtimeCopies).toMatch(/\/app\/drizzle/)
    expect(runtimeCopies).toMatch(/\/app\/scripts/)
    expect(runtimeCopies).not.toMatch(/\/app\/server/)
    expect(runtimeCopies).not.toMatch(/\/app\/shared/)
  })

  it('no file reachable from entrypoint.sh imports server/ or shared/', () => {
    const offenders: string[] = []
    for (const rel of closure) {
      const src = readFileSync(resolve(ROOT, rel), 'utf8')
      for (const line of src.split('\n')) {
        if (!/^\s*(import|export)\s|require\(/.test(line)) continue
        if (ABSENT_AT_RUNTIME.test(line)) offenders.push(`${rel}  ${line.trim().slice(0, 110)}`)
      }
    }
    expect(
      offenders,
      'A file reachable from entrypoint.sh imports server/ or shared/, which the runtime image does ' +
        'not copy. It resolves in dev and is MISSING in production, and entrypoint.sh runs these ' +
        'steps non-fatally — so the failure is a log line and a step that silently never ran. Move ' +
        'the shared value into scripts/ (see scripts/rls-roles.ts) and re-export it from server/.',
    ).toEqual([])
  })
})
