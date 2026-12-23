import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { changedFiles, classify, nightlyGateDue, PLUGIN_PATHS } from '../../../scripts/ci/changed-paths.mjs'

const ROOT = realpathSync(resolve(__dirname, '../../..'))

describe('which CI jobs a change needs', () => {
  it('runs every job when the base is unknown', () => {
    expect(classify(null)).toEqual({ plugin: true, code: true, localStack: true, volume: true })
  })

  it('skips the Windows and macOS plugin jobs for an app-only change', () => {
    expect(classify(['app/pages/index.vue', 'server/api/v1/me/ai-budget.get.ts', 'CHANGELOG.md'])).toEqual({ plugin: false, code: true, localStack: true, volume: false })
  })

  it.each([
    'plugin/scripts/emit.sh',
    'copilot-plugin/scripts/emit.ps1',
    'codex-plugin/scripts/codex-thread-sync.mjs',
    '.claude-plugin/marketplace.json',
    'tests/unit/plugin/status-ps1.test.ts',
    'tests/helpers/pwsh.ts',
    'scripts/check-plugin-version-bump.mjs',
    'docs/skills/tokenscope/tag.md',
    'server/azure/reader.ts',
    'server/utils/skill-prompts.gen.ts',
    'server/utils/mcp.ts',
    'shared/identity/email.ts',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'vitest.config.ts',
    '.gitattributes',
    '.github/workflows/ci.yml',
  ])('runs the plugin jobs when %s changes', (file) => {
    expect(classify(['app/app.vue', file]).plugin).toBe(true)
  })

  it('skips integration, smoke and the local stack for a docs-only change', () => {
    expect(classify(['docs/design/SPEC.md', 'README.md', 'docs/design/canvas/project/Home-1.dc.html', 'docs/wiki/images/flow.svg'])).toEqual({
      plugin: false,
      code: false,
      localStack: false,
      volume: false,
    })
  })

  it.each([
    'docs/design/reporting-consolidation/prototype.html',
    'docs/design/provider-wire-captures/github.json',
    'plugin/skills/tag/SKILL.md',
    'server/prompts/system.md',
    '.claude/agents/reviewer.md',
  ])('treats %s as code, since a check or the product reads it', (file) => {
    expect(classify([file]).code).toBe(true)
  })

  it('keeps the local stack when the guide it follows changes', () => {
    expect(classify(['docs/RUN-LOCALLY.md']).localStack).toBe(true)
  })

  it('treats tools as code, since unit tests cover the demo and publish tools', () => {
    expect(classify(['tools/demo/keeper.ts']).code).toBe(true)
  })

  it('treats an empty diff as code, so integration and smoke still run on a merge commit', () => {
    expect(classify([]).code).toBe(true)
  })
})

describe('when the volume gate runs', () => {
  it.each([
    'drizzle/migrations/0260_new_index.sql',
    'drizzle/schema/finops-campaign.ts',
    'server/usage/spend/daily.ts',
    'server/usage/rollup-gate.ts',
    'server/usage/me-usage-spend.ts',
    'server/usage/allowance-ask.ts',
    'server/utils/me-queries.ts',
    'tests/volume/seed.ts',
    'tests/volume/routes.ts',
    'tests/integration/volume/volume-gate.test.ts',
    'tests/integration/helpers/volume.ts',
    'scripts/ci/changed-paths.mjs',
    '.github/workflows/volume-gate.yml',
    '.github/workflows/volume-gate-nightly.yml',
  ])('runs on a pull request that changes %s', (file) => {
    expect(classify(['app/app.vue', file]).volume).toBe(true)
  })

  it.each([
    'server/api/v1/me/usage.get.ts',
    'app/pages/index.vue',
    'shared/finops/campaigns.ts',
    'tools/demo/finops.ts',
    'plugin/scripts/emit.sh',
    'infra/main.bicep',
    'tests/integration/demo/stories.test.ts',
    '.github/workflows/ci.yml',
    'docs/wiki/Home.md',
  ])('is left to the nightly run on a pull request that changes only %s', (file) => {
    expect(classify([file]).volume).toBe(false)
  })

  it('runs nightly when the server, app, shared code, schema, packages or the gate changed since its last pass', () => {
    for (const f of ['server/usage/insights.ts', 'app/pages/index.vue', 'shared/finops/levers.ts', 'drizzle/migrations/0260_x.sql', 'package-lock.json', 'tests/volume/seed.ts'])
      expect(nightlyGateDue(['docs/wiki/Home.md', f]), f).toBe(true)
  })

  it('skips the nightly run when only docs, tools, plugins, infra or other tests changed', () => {
    expect(nightlyGateDue(['docs/wiki/Home.md', 'tools/demo/keeper.ts', 'plugin/scripts/emit.sh', 'infra/main.bicep', 'tests/unit/demo/keeper-image.test.ts'])).toBe(false)
    expect(nightlyGateDue([])).toBe(false)
  })

  it('runs nightly when there is no passing run to compare with', () => {
    expect(nightlyGateDue(null)).toBe(true)
  })
})

describe('the plugin paths', () => {
  const importsOf = (file: string): string[] => {
    const text = readFileSync(file, 'utf8')
    const specs = [...text.matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)].map((m) => m[1]!)
    return specs
      .map((s) => resolve(dirname(file), s))
      .flatMap((p) => [p, `${p}.ts`, `${p}.mjs`, join(p, 'index.ts')])
      .filter((p) => existsSync(p) && !p.endsWith('/'))
      .filter((p) => !readdirSafe(p))
      .map((p) => realpathSync(p))
  }
  const readdirSafe = (p: string): boolean => {
    try {
      readdirSync(p)
      return true
    } catch {
      // absent-ok: not a directory, so it is a module file
      return false
    }
  }

  const reach = (): { appModules: string[]; read: string[] } => {
    const dir = join(ROOT, 'tests/unit/plugin')
    const seen = new Set<string>()
    const queue = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => join(dir, f))
    const read: string[] = []
    while (queue.length) {
      const f = queue.pop()!
      if (seen.has(f)) continue
      seen.add(f)
      if (f.startsWith(dir)) read.push(...[...readFileSync(f, 'utf8').matchAll(/'((?:server|shared)\/[^']+\.ts)'/g)].map((m) => m[1]!))
      for (const dep of importsOf(f)) {
        const rel = relative(ROOT, dep)
        if (!rel.startsWith('..') && !rel.includes('node_modules/')) queue.push(dep)
      }
    }
    return { appModules: [...seen].map((f) => relative(ROOT, f)).filter((f) => !f.startsWith('tests/unit/plugin/')), read }
  }
  const uncovered = (paths: RegExp[]): string[] => {
    const { appModules, read } = reach()
    return [...new Set([...appModules, ...read])].filter((f) => !paths.some((r) => r.test(f)))
  }

  it('cover every repo module the plugin tests import (their helpers included), and every one they read by path', () => {
    expect(uncovered(PLUGIN_PATHS)).toEqual([])
  })

  it('reports an app module the list leaves out (negative control)', () => {
    expect(uncovered(PLUGIN_PATHS.filter((r) => !r.source.startsWith('^shared')))).toContain('shared/identity/email.ts')
  })

  it('follows the plugin tests into the app modules they import and read (the scan is live)', () => {
    const { appModules, read } = reach()
    expect(appModules.length).toBeGreaterThanOrEqual(5)
    expect(read).toContain('server/utils/mcp.ts')
  })
})

describe('the changed files', () => {
  let repo = ''
  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true })
    repo = ''
  })
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8' }).trim()

  it('lists both paths of a moved file, so code moved into docs is not docs-only', () => {
    repo = mkdtempSync(join(tmpdir(), 'changed-paths-'))
    git('init', '-q')
    mkdirSync(join(repo, 'server'))
    writeFileSync(join(repo, 'server/x.ts'), 'export const x = 1\n')
    git('add', '.')
    git('commit', '-qm', 'one')
    const base = git('rev-parse', 'HEAD')
    mkdirSync(join(repo, 'docs'))
    git('mv', 'server/x.ts', 'docs/x.md')
    git('commit', '-qm', 'two')
    const files = changedFiles(base, 'HEAD', repo)
    expect(files).toEqual(expect.arrayContaining(['server/x.ts', 'docs/x.md']))
    expect(classify(files).code).toBe(true)
  })

  it('writes its outputs when run by a relative path, through a link, from a folder with a space', () => {
    repo = mkdtempSync(join(tmpdir(), 'changed paths '))
    const out = join(repo, 'out.txt')
    writeFileSync(out, '')
    symlinkSync(join(ROOT, 'scripts/ci/changed-paths.mjs'), join(repo, 'link.mjs'))
    execFileSync(process.execPath, ['link.mjs', '0000000000000000000000000000000000000000', 'HEAD'], { cwd: repo, env: { ...process.env, GITHUB_OUTPUT: out } })
    expect(readFileSync(out, 'utf8')).toBe('plugin=true\ncode=true\nlocal_stack=true\nvolume=true\n')
  })

  it('runs everything when the base is all zeros or unknown to the clone', () => {
    expect(changedFiles('0000000000000000000000000000000000000000', 'HEAD')).toBeNull()
    expect(changedFiles('', 'HEAD')).toBeNull()
  })
})
