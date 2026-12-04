import { describe, it, expect } from 'vitest'
import { buildSessionUsageKql, buildSessionUsageKqlGenAI } from '../../../server/azure/reader'

function boundScalars(kql: string): Set<string> {
  const bound = new Set<string>()
  for (const m of kql.matchAll(/(_[a-z0-9_]+)\s*=/gi)) bound.add(m[1]!)
  return bound
}

function finalClauseScalars(kql: string): string[] {
  const lines = kql.split('\n').filter((l) => l.includes('| project '))
  const final = lines[lines.length - 1] ?? ''
  return [...new Set([...final.matchAll(/(_[a-z0-9_]+)/gi)].map((m) => m[1]!))]
}

const BUILDERS: ReadonlyArray<[string, (id: string) => string]> = [
  ['buildSessionUsageKql', (id) => buildSessionUsageKql(id)],
  ['buildSessionUsageKqlGenAI', (id) => buildSessionUsageKqlGenAI(id)],
]

const SESSION_ID = '00000000-0000-4000-8000-000000000001'

describe('shared KQL final projection', () => {
  for (const [name, build] of BUILDERS) {
    it(`${name} binds every scalar its final projection reads`, () => {
      const kql = build(SESSION_ID)
      const bound = boundScalars(kql)
      const missing = finalClauseScalars(kql).filter((s) => !bound.has(s))

      expect(
        missing,
        `${name} projects ${missing.join(', ')} without binding them. Log Analytics ` +
          `rejects the whole query as an unresolved scalar — and if the builder is ` +
          `behind a feature flag, nothing notices until the flag is turned on. ` +
          `Add each to this builder's extend/project, even as a constant ''.`,
      ).toEqual([])
    })
  }

  it('covers every builder that uses the shared clause', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const src = readFileSync(resolve(process.cwd(), 'server/azure/reader.ts'), 'utf8')
    const callSites = [...src.matchAll(/kqlFinalProjectClause\(\)/g)].length - 1
    expect(
      callSites,
      `reader.ts has ${callSites} builders using the shared final projection but this ` +
        `test exercises ${BUILDERS.length}. Add the new builder to BUILDERS.`,
    ).toBe(BUILDERS.length)
  })
})
