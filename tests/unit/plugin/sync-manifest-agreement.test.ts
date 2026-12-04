// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MANIFEST, generateAll, splitFrontmatter, renderFor } from '../../../scripts/sync-skill-prompts.mjs'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const ROOT = process.cwd()

function manifest(relPath: string): string[] {
  const src = readFileSync(join(ROOT, relPath), 'utf8')
  const start = src.indexOf('const FILES = [')
  expect(start, `${relPath} has no FILES array`).toBeGreaterThan(-1)
  const body = src.slice(start, src.indexOf('\n]', start))
  return [...body.matchAll(/'([^']+\.(?:mjs|sh))'/g)].map((m) => m[1]).sort()
}

describe('sync manifests agree', () => {
  it('every file the syncer vendors is also gated by the drift checker', () => {
    const synced = manifest('scripts/sync-copilot-plugin.mjs')
    const checked = manifest('scripts/check-copilot-plugin-sync.mjs')
    expect(synced.length).toBeGreaterThan(0)
    expect(synced.filter((f) => !checked.includes(f))).toEqual([])
    expect(checked.filter((f) => !synced.includes(f))).toEqual([])
  })

  it('gates the store-layout module specifically', () => {
    expect(manifest('scripts/check-copilot-plugin-sync.mjs')).toContain('device-store.mjs')
  })
})

describe.skipIf(PUBLIC_SNAPSHOT)('skill-prompt targets agree with the files on disk', () => {
  const targets = MANIFEST.flatMap((m: { targets: Array<{ path: string }> }) => m.targets.map((t) => t.path))

  it('the checker compares every target the syncer writes, and nothing else', () => {
    const written = Object.keys(generateAll()).filter((p) => p !== 'server/utils/skill-prompts.gen.ts')
    expect(written.sort()).toEqual([...targets].sort())
  })

  it.each(targets)('%s carries the generated marker', (path) => {
    expect(readFileSync(join(ROOT, path), 'utf8')).toMatch(/\n<!-- generated from docs\/skills\/tokenscope\/[\w-]+\.md/)
  })

  it('hand-written plugin files carry no generated marker', () => {
    for (const path of [
      'plugin/commands/status.md',
      'plugin/commands/statusline.md',
      'plugin/commands/backfill.md',
      'plugin/commands/activity.md',
      'copilot-plugin/skills/status/SKILL.md',
      'copilot-plugin/skills/activity/SKILL.md',
    ]) {
      expect(readFileSync(join(ROOT, path), 'utf8'), path).not.toContain('<!-- generated from')
    }
  })
})


describe('skill sources read the same with CRLF line endings (a Windows checkout)', () => {
  const LF = "---\nname: demo-skill\ndescription: 'It''s a demo'\n---\n\nline one\n<!-- client:copilot-cli -->\nonly copilot\n<!-- /client -->\nline two\n"
  const CRLF = LF.replaceAll('\n', '\r\n')

  it('parses the frontmatter and yields byte-identical parts', () => {
    const a = splitFrontmatter(LF, 'demo.md')
    const b = splitFrontmatter(CRLF, 'demo.md')
    expect(b).toEqual(a)
    expect(b.name).toBe('demo-skill')
    expect(b.description).toBe("It's a demo")
    expect(b.body).not.toContain('\r')
  })

  it('renders the same text for every client whatever the input line endings', () => {
    for (const kind of ['mcp', 'skill', 'claude-code', 'copilot-cli']) {
      expect(renderFor(splitFrontmatter(CRLF, 'demo.md').body, kind, 'demo.md')).toBe(
        renderFor(splitFrontmatter(LF, 'demo.md').body, kind, 'demo.md'),
      )
    }
  })
})
