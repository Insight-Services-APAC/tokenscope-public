import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const WORKERS = join(REPO, 'server', 'workers')

function laneModules(): string[] {
  return readdirSync(WORKERS)
    .filter((f) => /^provider-.*\.ts$/.test(f))
    .sort()
    .map((f) => join('server', 'workers', f))
}

const REFERENCE =
  /#\d+|\bUF-\d+\b|\bmig(ration)? ?0\d{3}\b|\b0\d{3}[_:]|feat\/[a-z0-9-]+|provider-wire-captures/i

const DEFERRAL =
  new RegExp('\\b(' + ['TO' + 'DO', 'FIX' + 'ME', 'X' + 'XX'].join('|') + '|for now|not yet|unbuilt|until then|until it lands|when it lands|once it lands|deferred|arm only|only arm|not supported|does not exist here)\\b', 'i')

const PROVIDER_CONDITION =
  /(===|!==|<>|\s=\s|NOT IN|\bIN\b)\s*'(anthropic|github)'|'(anthropic|github)'\s*(===|!==|<>)/

function context(lines: string[], i: number, radius: number): string {
  return lines.slice(Math.max(0, i - radius), i + radius + 1).join('\n')
}

function scan(rule: RegExp, radius: number): string[] {
  const offenders: string[] = []
  for (const rel of laneModules()) {
    const lines = readFileSync(join(REPO, rel), 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (!rule.test(line)) return
      if (REFERENCE.test(context(lines, i, radius))) return
      offenders.push(`${rel}:${i + 1}  ${line.trim()}`)
    })
  }
  return offenders
}

describe('the normalised-lane modules carry no scaffolding without an expiry', () => {
  it('finds the modules by glob, so a new arm is in scope the day it exists', () => {
    const modules = laneModules()
    expect(modules).toContain('server/workers/provider-transform.ts')
    expect(modules).toContain('server/workers/provider-transform-github.ts')
    expect(modules).toContain('server/workers/provider-fact.ts')
  })

  it('RULE 1 — every deferral names a task, migration, branch or capture', () => {
    expect(scan(DEFERRAL, 8)).toEqual([])
  })

  it('RULE 2 — provider-conditional branches live only in a provider arm module', () => {
    const codeOnly = (src: string): string[] =>
      src
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
        .split('\n')
        .map((line) => line.replace(/\s\/\/.*$/, '').replace(/^\s*\/\/.*$/, ''))
    const offenders = laneModules()
      .filter((rel) => !/provider-transform-(anthropic|github)\.ts$/.test(rel))
      .flatMap((rel) =>
        codeOnly(readFileSync(join(REPO, rel), 'utf8'))
          .map((line, i) => [i + 1, line] as const)
          .filter(([, line]) => !/^\s*(export\s+)?type\s/.test(line))
          .filter(([, line]) => PROVIDER_CONDITION.test(line))
          .map(([n, line]) => `${rel}:${n}  ${line.trim()}`),
      )
    expect(offenders).toEqual([])
  })

  it('the rules can actually fire — a deferral with no reference is caught', () => {
    expect(DEFERRAL.test('// GitHub arm not yet built')).toBe(true)
    expect(REFERENCE.test('// GitHub arm not yet built')).toBe(false)
    expect(REFERENCE.test('// GitHub arm is #49; delete when it lands')).toBe(true)
    expect(PROVIDER_CONDITION.test("if (provider === 'anthropic') return")).toBe(true)
    expect(PROVIDER_CONDITION.test("WHERE r.provider = 'github'")).toBe(true)
    expect(PROVIDER_CONDITION.test("      provider: 'github' as const,")).toBe(false)
  })
})
