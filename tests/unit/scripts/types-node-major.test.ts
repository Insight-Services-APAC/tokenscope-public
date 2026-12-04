// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(__dirname, '../../..')
const SHIPPED_DOCKERFILES = ['Dockerfile']

export function dockerNodeMajors(dockerfile: string): number[] {
  const majors: number[] = []
  for (const line of dockerfile.split('\n')) {
    const m = line.match(/^\s*FROM\s+(?:--\S+\s+)?node:v?(\d+)(?=[.\-@\s]|$)/i)
    if (m) majors.push(Number(m[1]))
  }
  return majors
}

export function rangeMajor(range: string | undefined): number | null {
  const m = String(range ?? '').trim().match(/^[\^~]?v?(\d+)(?:\.[\dx]+){0,2}(?:-[\w.]+)?$/)
  return m ? Number(m[1]) : null
}

export function majorProblems(typesRange: string | undefined, dockerfile: string, name = 'Dockerfile'): string[] {
  const types = rangeMajor(typesRange)
  const images = dockerNodeMajors(dockerfile)
  const fix = `Set @types/node in package.json and the node:<major> image in ${name} to the same major.`
  if (types === null) return [`@types/node range ${JSON.stringify(typesRange ?? null)} does not fix a major. Pin it as ^N.x (for example ^24.0.0). ${fix}`]
  if (!images.length) return [`${name} has no \`FROM node:<major>\` line, so the Node major cannot be compared. ${fix}`]
  return images
    .filter((m) => m !== types)
    .map((m) => `@types/node is ${types} but ${name} builds from node:${m}. ${fix}`)
}

describe('@types/node matches the shipped Node major', () => {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const typesRange: string | undefined = pkg.devDependencies?.['@types/node'] ?? pkg.dependencies?.['@types/node']

  for (const file of SHIPPED_DOCKERFILES) {
    it(`package.json agrees with ${file}`, () => {
      const text = readFileSync(resolve(root, file), 'utf8')
      expect(dockerNodeMajors(text).length, `${file} names a Node image`).toBeGreaterThan(0)
      expect(majorProblems(typesRange, text, file)).toEqual([])
    })
  }

  describe('the comparison itself', () => {
    const multiStage = 'FROM node:24-slim AS deps\nFROM deps AS prod-deps\nFROM node:24.1.0-alpine AS runtime\n'

    it('reads only Node images, whatever the tag spelling', () => {
      expect(dockerNodeMajors(multiStage)).toEqual([24, 24])
      expect(dockerNodeMajors('FROM --platform=linux/amd64 node:22\n')).toEqual([22])
    })

    it('accepts equal majors', () => {
      expect(majorProblems('^24.19.2', multiStage)).toEqual([])
    })

    it('negative control: a mismatched fixture is flagged, with the fix named', () => {
      const problems = majorProblems('^22.10.0', multiStage)
      expect(problems).toHaveLength(2)
      expect(problems[0]).toContain('@types/node is 22 but Dockerfile builds from node:24')
      expect(problems[0]).toContain('same major')
    })

    it('flags a Dockerfile with no Node image and a missing @types/node', () => {
      expect(majorProblems('^24.0.0', 'FROM alpine\n')).toHaveLength(1)
      expect(majorProblems(undefined, multiStage)).toHaveLength(1)
    })

    it('rejects ranges that permit more than one major', () => {
      for (const r of ['>=24.0.0', '*', '24.x || 25.x', '>24', 'latest']) {
        expect(rangeMajor(r), r).toBeNull()
        expect(majorProblems(r, multiStage)[0], r).toContain('Pin it as ^N.x')
      }
      for (const r of ['24.1.0', '^24.19.2', '~24.0.0']) expect(rangeMajor(r), r).toBe(24)
    })
  })
})
