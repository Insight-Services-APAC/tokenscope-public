import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()

function readJson(relPath: string) {
  return JSON.parse(readFileSync(join(ROOT, relPath), 'utf8'))
}

const marketplace = readJson('.claude-plugin/marketplace.json')
const claudePlugin = readJson('plugin/.claude-plugin/plugin.json')
const copilotPlugin = readJson('copilot-plugin/plugin.json')

function marketplaceEntry(name: string) {
  const entry = (marketplace.plugins ?? []).find((p: { name: string }) => p.name === name)
  expect(entry, `marketplace.json has no "${name}" plugin entry`).toBeDefined()
  return entry
}

describe('plugin version lockstep (marketplace is what the fleet auto-updates from)', () => {
  it('tokenscope: marketplace entry version === plugin.json version', () => {
    expect(marketplaceEntry('tokenscope').version).toBe(claudePlugin.version)
  })

  it('tokenscope: marketplace metadata.version tracks the tokenscope plugin version', () => {
    expect(marketplace.metadata.version).toBe(claudePlugin.version)
  })

  it('tokenscope-copilot: marketplace entry version === copilot-plugin/plugin.json version', () => {
    expect(marketplaceEntry('tokenscope-copilot').version).toBe(copilotPlugin.version)
  })

  it('versions are well-formed semver-ish x.y.z', () => {
    for (const v of [claudePlugin.version, copilotPlugin.version, marketplace.metadata.version]) {
      expect(v).toMatch(/^\d+\.\d+\.\d+$/)
    }
  })
})

function readIfExists(p: string): string {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

function walk(dir: string, pattern: RegExp): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, pattern))
    else if (entry.isFile() && pattern.test(entry.name)) out.push(full)
  }
  return out
}

describe('distribution manifest — S1: every file under plugin/scripts/ must be reachable', () => {
  const scriptsDir = join(ROOT, 'plugin/scripts')
  const scriptFiles = readdirSync(scriptsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.(mjs|sh)$/.test(e.name))
    .map((e) => e.name)

  const referenceCorpusPaths = [
    join(ROOT, 'plugin/hooks/hooks.json'),
    ...walk(join(ROOT, 'plugin/hooks'), /\.mjs$/),
    ...walk(join(ROOT, 'plugin/commands'), /\.md$/),
    join(ROOT, 'plugin/.mcp.json'),
    join(ROOT, 'plugin/README.md'),
    ...scriptFiles.map((f) => join(scriptsDir, f)),
    join(ROOT, 'copilot-plugin/hooks/hooks.json'),
    ...walk(join(ROOT, 'copilot-plugin/hooks'), /\.mjs$/),
    ...walk(join(ROOT, 'copilot-plugin/skills'), /\.md$/),
    join(ROOT, 'scripts/sync-copilot-plugin.mjs'),
    join(ROOT, 'scripts/check-copilot-plugin-sync.mjs'),
  ]

  it('every plugin/scripts/*.{mjs,sh} file is named somewhere OUTSIDE its own content', () => {
    const unreferenced: string[] = []
    for (const file of scriptFiles) {
      const corpus = referenceCorpusPaths
        .filter((p) => join(scriptsDir, file) !== p)
        .map(readIfExists)
        .join('\n')
      if (!corpus.includes(file)) unreferenced.push(file)
    }
    expect(unreferenced, `unreferenced under plugin/scripts/: ${unreferenced.join(', ')}`).toEqual([])
  })

  it.each(['statusline.mjs', 'statusline-toggle.mjs', 'tokenscope-reader.mjs', 'otlp-logs.mjs'])(
    '%s is present and reachable',
    (name) => {
      expect(scriptFiles).toContain(name)
    },
  )
})

describe('sync manifest — S1: every file a copilot-plugin/scripts/*.mjs sibling imports is tracked for drift', () => {
  const DELIBERATELY_NOT_VENDORED = new Set(['enrollment-secret.mjs', 'landed-check.mjs'])

  const syncScriptSrc = readFileSync(join(ROOT, 'scripts/sync-copilot-plugin.mjs'), 'utf8')
  const filesListNames = [...syncScriptSrc.matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1])

  const copilotScriptsDir = join(ROOT, 'copilot-plugin/scripts')
  const copilotScriptFiles = readdirSync(copilotScriptsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.mjs'))
    .map((e) => e.name)

  it('the FILES list is non-empty (sanity: the regex above actually matched something)', () => {
    expect(filesListNames.length).toBeGreaterThan(0)
  })

  for (const importer of copilotScriptFiles) {
    it(`${importer}: every local import is either vendor-tracked or a documented exemption`, () => {
      const src = readFileSync(join(copilotScriptsDir, importer), 'utf8')
      const localImports = [...src.matchAll(/from\s+'\.\/([\w.-]+\.mjs)'/g)].map((m) => m[1])
      const untracked = localImports.filter(
        (name) => !filesListNames.includes(name) && !DELIBERATELY_NOT_VENDORED.has(name),
      )
      expect(untracked, `${importer} imports ${untracked.join(', ')} — not in sync-copilot-plugin.mjs's FILES and not a documented exemption`).toEqual([])
    })
  }
})
