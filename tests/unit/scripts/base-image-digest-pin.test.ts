// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const root = resolve(__dirname, '../../..')

const PUBLIC_DOCKERFILES = ['Dockerfile', 'tools/fake-azure-monitor/Dockerfile', 'tools/synthetic-anthropic-api/Dockerfile']

const BUILD_ARG_BASES: Record<string, string> = {
  'tools/demo/keeper.Dockerfile': 'builds on the app image just built from the pinned Dockerfile, passed in by tools/demo/up.sh',
}

function dockerfiles(): string[] {
  return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /(^|\/)(Dockerfile|[^/]+\.Dockerfile)$/.test(f))
}

export function unpinnedRegistryImages(dockerfile: string): string[] {
  const lines = dockerfile.replace(/\\\r?\n/g, ' ').split(/\r?\n/)
  const args = new Map<string, string | undefined>()
  const stages = new Set<string>()
  const unpinned: string[] = []
  for (const line of lines) {
    const arg = line.match(/^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(\S+))?/i)
    if (arg) {
      args.set(arg[1]!, arg[2])
      continue
    }
    const from = line.match(/^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i)
    if (!from) continue
    const image = from[1]!.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name: string) => args.get(name) ?? whole)
    const resolved = !image.includes('$')
    if (!stages.has(image) && image !== 'scratch' && !(resolved && /@sha256:[0-9a-f]{64}$/.test(image))) unpinned.push(image)
    if (from[2]) stages.add(from[2])
  }
  return unpinned
}

function dockerEcosystemBlock(config: string): string {
  const start = config.indexOf('- package-ecosystem: docker')
  if (start < 0) return ''
  const next = config.indexOf('- package-ecosystem:', start + 1)
  return config
    .slice(start, next < 0 ? undefined : next)
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n')
}

describe('base images are pinned by digest, so a retagged upstream image needs a reviewed PR', () => {
  const digest = `sha256:${'a'.repeat(64)}`

  it('flags a tag without a digest and accepts a pinned image, an earlier stage and scratch (negative control)', () => {
    expect(unpinnedRegistryImages(`FROM node:24-slim AS deps\nFROM deps AS prune\n`)).toEqual(['node:24-slim'])
    expect(unpinnedRegistryImages(`FROM node:24-slim@${digest} AS deps\nFROM deps AS prune\nFROM scratch\n`)).toEqual([])
    expect(unpinnedRegistryImages(`FROM --platform=linux/amd64 \\\n  node:24-slim AS x\n`)).toEqual(['node:24-slim'])
  })

  it('resolves an ARG default and flags a base that only a build argument names', () => {
    expect(unpinnedRegistryImages(`ARG BASE=node:24-slim\nFROM \${BASE}\n`)).toEqual(['node:24-slim'])
    expect(unpinnedRegistryImages(`ARG BASE=node:24-slim@${digest}\nFROM $BASE\n`)).toEqual([])
    expect(unpinnedRegistryImages(`ARG BASE\nFROM \${BASE}\n`)).toEqual(['${BASE}'])
  })

  const files = dockerfiles()

  it('finds the Dockerfiles the public mirror also ships (the scan is live)', () => {
    expect(files).toEqual(expect.arrayContaining(PUBLIC_DOCKERFILES))
    expect(files.length).toBeGreaterThanOrEqual(PUBLIC_DOCKERFILES.length)
  })

  for (const file of files) {
    it(`${file} pins every registry image by digest`, () => {
      const unpinned = unpinnedRegistryImages(readFileSync(resolve(root, file), 'utf8'))
      expect(unpinned).toEqual(file in BUILD_ARG_BASES ? unpinned.filter((i) => i.startsWith('$')) : [])
    })
  }

  it('Dependabot watches every folder that holds a registry-based Dockerfile', () => {
    const block = dockerEcosystemBlock(readFileSync(resolve(root, '.github/dependabot.yml'), 'utf8'))
    for (const file of files.filter((f) => !(f in BUILD_ARG_BASES))) {
      const dir = dirname(file) === '.' ? '/' : `/${dirname(file)}`
      expect(block, `${dir} in the docker ecosystem`).toContain(`"${dir}"`)
    }
  })
})
