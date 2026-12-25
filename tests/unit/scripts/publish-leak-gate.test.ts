// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile, mkdir, symlink, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const exec = promisify(execFile)
const GATE = resolve(__dirname, '../../../tools/publish/leak-gate.sh')
const FORBIDDEN_EMAIL = ['owner', '@', 'insight', '.com'].join('')

let dir = ''

async function gate(files: Record<string, string>): Promise<string[]> {
  const root = await mkdtemp(join(dir, 'case-'))
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true })
    await writeFile(join(root, name), body)
  }
  const { stdout } = await exec('bash', [GATE, root])
  return stdout.split('\n').filter(Boolean).map((l) => l.replace(`${root}/`, ''))
}

describe.skipIf(PUBLIC_SNAPSHOT)('publish leak gate', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ts-leak-gate-'))
  })
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('catches a forbidden identifier on the same line as an allowed phrase', async () => {
    const hits = await gate({ 'docs/a.md': `Application Insights alerts go to ${FORBIDDEN_EMAIL}\n` })
    expect(hits).toEqual([`docs/a.md:1:Application Insights alerts go to ${FORBIDDEN_EMAIL}`])
  })

  it('passes a line whose only match is an allowed phrase', async () => {
    expect(await gate({ 'a.md': 'Send traces to Application Insights and Azure Monitor\n' })).toEqual([])
  })

  it('still catches a forbidden identifier on its own line, with its line number', async () => {
    expect(await gate({ 'b.txt': `ok\ncontact ${FORBIDDEN_EMAIL}\n` })).toEqual([`b.txt:2:contact ${FORBIDDEN_EMAIL}`])
  })

  it('an empty tree is clean and exits 0', async () => {
    expect(await gate({ 'c.txt': 'nothing here\n' })).toEqual([])
  })

  const NAME = ['vana', 'mo'].join('')

  it('catches a name in a file name, a folder name and a symlink target', async () => {
    const root = await mkdtemp(join(dir, 'case-'))
    await mkdir(join(root, `docs-${NAME}`))
    await writeFile(join(root, `docs-${NAME}`, 'a.md'), 'clean\n')
    await symlink(`/home/${NAME}/notes`, join(root, 'link'))
    const { stdout } = await exec('bash', [GATE, root])
    expect(stdout).toContain(`${root}/docs-${NAME}:name:docs-${NAME}\n`)
    expect(stdout).toContain(`${root}/link:link:/home/${NAME}/notes\n`)
  })

  it('catches a name inside a binary file', async () => {
    const hits = await gate({ 'shot.png': `\u0089PNG\u0000\u0000 author ${NAME} \u0000\n` })
    expect(hits).toHaveLength(1)
    expect(hits[0]).toContain('shot.png:1:')
  })

  it('judges names inside the tree only, never the folder it sits in', async () => {
    const root = join(await mkdtemp(join(dir, 'case-')), NAME)
    await mkdir(root)
    await writeFile(join(root, 'a.md'), 'clean\n')
    expect((await exec('bash', [GATE, root])).stdout).toBe('')
  })

  it.each([
    ['a pattern that does not compile', 'gate-patterns.txt', '(unclosed\n'],
    ['an allow phrase that does not compile', 'allow-patterns.txt', '(unclosed\n'],
  ])('fails, rather than passing, on %s', async (_name, file, body) => {
    const tool = await mkdtemp(join(dir, 'tool-'))
    for (const f of ['leak-gate.sh', 'gate-patterns.txt', 'allow-patterns.txt']) await copyFile(join(GATE, '..', f), join(tool, f))
    await writeFile(join(tool, file), body)
    await writeFile(join(tool, 'tree.md'), FORBIDDEN_EMAIL)
    await expect(exec('bash', [join(tool, 'leak-gate.sh'), tool])).rejects.toMatchObject({ code: 2 })
  })

  it('fails on a folder it cannot read', async () => {
    await expect(exec('bash', [GATE, join(dir, 'not-there')])).rejects.toMatchObject({ code: 2 })
  })
})
