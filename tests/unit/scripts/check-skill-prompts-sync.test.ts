// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const REPO = process.cwd()
const CHECK = join(REPO, 'scripts/check-skill-prompts-sync.mjs')
const TREE = [
  'docs/skills/tokenscope',
  'server/utils/skill-prompts.gen.ts',
  'plugin/commands/setup.md',
  'copilot-plugin/skills/tokenscope-setup/SKILL.md',
  'copilot-plugin/skills/tag/SKILL.md',
  'copilot-plugin/skills/project/SKILL.md',
  'copilot-plugin/skills/usage/SKILL.md',
]

let tmp: string

function copyTree(into: string, skip: string[] = []) {
  for (const rel of TREE.filter((r) => !skip.includes(r))) {
    mkdirSync(dirname(join(into, rel)), { recursive: true })
    cpSync(join(REPO, rel), join(into, rel), { recursive: true })
  }
}

function runCheck(root: string) {
  const r = spawnSync(process.execPath, [CHECK, '--root', root], { encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'skill-sync-'))
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

// why(invariant): the public mirror drops docs/skills, the source this check compares; the check itself reports that and exits 0 there.
describe.skipIf(PUBLIC_SNAPSHOT)('check-skill-prompts-sync', () => {
  it('exits 0 on a clean tree', () => {
    copyTree(tmp)
    const r = runCheck(tmp)
    expect(r.out).toContain('in sync')
    expect(r.code).toBe(0)
  })

  it.each([
    'server/utils/skill-prompts.gen.ts',
    'plugin/commands/setup.md',
    'copilot-plugin/skills/tokenscope-setup/SKILL.md',
    'copilot-plugin/skills/tag/SKILL.md',
    'copilot-plugin/skills/project/SKILL.md',
    'copilot-plugin/skills/usage/SKILL.md',
  ])('exits 1 naming %s when only that target drifts', (target) => {
    copyTree(tmp)
    const file = join(tmp, target)
    writeFileSync(file, `${readFileSync(file, 'utf8')}\nhand edit\n`)
    const r = runCheck(tmp)
    expect(r.code).toBe(1)
    expect(r.out).toContain(target)
    const named = r.out.split('\n').filter((l) => l.startsWith('   - '))
    expect(named).toEqual([`   - ${target}`])
  })

  it('exits 1 naming a target that is missing', () => {
    copyTree(tmp, ['copilot-plugin/skills/usage/SKILL.md'])
    const r = runCheck(tmp)
    expect(r.code).toBe(1)
    expect(r.out).toContain('copilot-plugin/skills/usage/SKILL.md')
  })

  it('exits 1 on every target when a source edit is not regenerated', () => {
    copyTree(tmp)
    const src = join(tmp, 'docs/skills/tokenscope/project.md')
    writeFileSync(src, readFileSync(src, 'utf8').replace('List your budgets', 'List your budgets (edited)'))
    const r = runCheck(tmp)
    expect(r.code).toBe(1)
    expect(r.out).toContain('server/utils/skill-prompts.gen.ts')
    expect(r.out).toContain('copilot-plugin/skills/project/SKILL.md')
  })

  it('exits 0 with "source absent" when the public mirror has no docs/skills', () => {
    copyTree(tmp, ['docs/skills/tokenscope'])
    const r = runCheck(tmp)
    expect(r.code).toBe(0)
    expect(r.out).toContain('source absent')
  })
})
