// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { countLines, countMarkers, countSuppressions, countTrackedMarkers, countTrackedSuppressions, gateTestFiles, gateTestGaps, scan } from '../../../scripts/lib/quality-scan.mjs'

const exec = promisify(execFile)
const ROOT = resolve(__dirname, '../../..')
const SCRIPT = join(ROOT, 'scripts/check-quality-ratchet.mjs')

const MARK = 'TO' + 'DO'
const DISABLE = '// eslint-' + 'disable-next-line no-console'
const TS_IGNORE = '// @ts-' + 'ignore'

async function run(cwd: string, ...args: string[]): Promise<{ code: number; out: string }> {
  try {
    const r = await exec('node', [SCRIPT, ...args], { cwd })
    return { code: 0, out: r.stdout + r.stderr }
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string }
    return { code: err.code, out: err.stdout + err.stderr }
  }
}

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

const OTHER_RULES = { comments: {}, 'gate-test-negative-control': {}, 'gate-test-scan-live': {}, 'plugin-trust': {} }
const full = (b: object) => ({ ...OTHER_RULES, ...b })

function tree(files: Record<string, string>, baseline?: object): string {
  dir = mkdtempSync(join(tmpdir(), 'ratchet-'))
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), text)
  }
  if (baseline) writeFileSync(join(dir, 'quality-baseline.json'), JSON.stringify(full(baseline)))
  return dir
}

const baselineOf = (d: string) => JSON.parse(readFileSync(join(d, 'quality-baseline.json'), 'utf8'))
const git = (d: string) => (...a: string[]) => exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: d })
async function commitAsBase(d: string) {
  const g = git(d)
  await g('init', '-q')
  await g('add', '-A')
  await g('commit', '-q', '-m', 'base')
  await g('update-ref', 'refs/remotes/origin/main', 'HEAD')
}

describe('check-quality-ratchet', () => {
  it('passes when no count changed', async () => {
    const d = tree({ 'server/a.ts': `${DISABLE}\nconsole.log(1)\n` }, { markers: {}, suppressions: { 'server/a.ts': 1 } })
    expect(await run(d)).toMatchObject({ code: 0 })
  })

  it('fails a count that grew, naming the rule, the file and the fix', async () => {
    const d = tree(
      { 'server/a.ts': `${DISABLE}\n${TS_IGNORE}\nconst x = 1\n`, 'app/b.vue': `<!-- ${MARK} later -->\n` },
      { markers: {}, suppressions: { 'server/a.ts': 1 } },
    )
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('suppressions: server/a.ts  1 -> 2')
    expect(r.out).toContain('markers: app/b.vue  0 -> 1')
    expect(r.out).toContain('Instead: Fix the lint or type error')
    expect(r.out).toContain('Instead: Do the work in this PR')
  })

  it('fails a count that went down until the baseline is updated, and --update lowers it', async () => {
    const d = tree({ 'server/a.ts': 'const x = 1\n' }, { markers: {}, suppressions: { 'server/a.ts': 2 } })
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('suppressions: server/a.ts  2 -> 0')
    expect(r.out).toContain('--update')
    expect(await run(d, '--update')).toMatchObject({ code: 0 })
    expect(baselineOf(d)).toEqual(full({ markers: {}, suppressions: {} }))
    expect(await run(d)).toMatchObject({ code: 0 })
  })

  it('--update refuses while any count has grown and leaves the baseline alone', async () => {
    const before = { markers: { 'server/a.ts': 1 }, suppressions: {} }
    const d = tree({ 'server/a.ts': `// ${MARK} one\n// ${MARK} two\n` }, before)
    const r = await run(d, '--update')
    expect(r.code).toBe(1)
    expect(r.out).toContain('only lowers counts')
    expect(baselineOf(d)).toEqual(full(before))
  })

  it('ignores a baseline entry for a file that is not in the tree (the public snapshot leaves files out)', async () => {
    const d = tree({ 'server/a.ts': 'const x = 1\n' }, { markers: { 'server/gone.ts': 3 }, suppressions: {} })
    expect(await run(d)).toMatchObject({ code: 0 })
  })

  it('treats a renamed file as a move: no growth, but the baseline must be rewritten', async () => {
    const d = tree({ 'server/new-name.ts': `${DISABLE}\n${DISABLE}\n` }, { markers: {}, suppressions: { 'server/old-name.ts': 2 } })
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).not.toContain('grew')
    expect(r.out).toContain('suppressions: server/new-name.ts  new path, 2')
    expect(await run(d, '--update')).toMatchObject({ code: 0 })
    expect(baselineOf(d)).toEqual(full({ markers: {}, suppressions: { 'server/new-name.ts': 2 } }))
  })

  it('a new file carrying more than the gone files held is growth', async () => {
    const d = tree({ 'server/new-name.ts': `${DISABLE}\n${DISABLE}\n${DISABLE}\n` }, { markers: {}, suppressions: { 'server/old-name.ts': 2 } })
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('suppressions: server/new-name.ts  0 -> 3')
  })

  it('refuses a committed baseline that raises a ceiling set on the base branch', async () => {
    const d = tree({ 'server/a.ts': `${DISABLE}\n${DISABLE}\n` }, { markers: {}, suppressions: { 'server/a.ts': 1 } })
    await commitAsBase(d)
    writeFileSync(join(d, 'quality-baseline.json'), JSON.stringify(full({ markers: {}, suppressions: { 'server/a.ts': 2 } })))
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('raises 1 ceiling(s) set on origin/main')
    expect(r.out).toContain('suppressions: server/a.ts  1 -> 2')
  })

  it('a gone file allowance kept in the baseline cannot be spent again in a later PR', async () => {
    const d = tree(
      { 'server/new.ts': `${DISABLE}\n`, 'server/extra.ts': `${DISABLE}\n` },
      { markers: {}, suppressions: { 'server/old.ts': 1, 'server/new.ts': 1 } },
    )
    await commitAsBase(d)
    writeFileSync(
      join(d, 'quality-baseline.json'),
      JSON.stringify(full({ markers: {}, suppressions: { 'server/old.ts': 1, 'server/new.ts': 1, 'server/extra.ts': 1 } })),
    )
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('suppressions: server/extra.ts  0 -> 1')
  })

  it('refuses a baseline whose counts are not non-negative integers', async () => {
    const d = tree({ 'server/a.ts': `${DISABLE}\n${DISABLE}\n` }, { markers: {}, suppressions: { 'server/a.ts': 'disabled' } })
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('"suppressions" -> "server/a.ts" is "disabled"')
  })

  it('scans PowerShell, Python and CSS files too', async () => {
    const d = tree(
      { 'plugin/scripts/x.ps1': `# ${MARK} a\n`, 'app/assets/x.css': `/* ${MARK} b */\n`, 'scripts/x.py': `# ${MARK} c\n` },
      { markers: {}, suppressions: {} },
    )
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('markers: plugin/scripts/x.ps1  0 -> 1')
    expect(r.out).toContain('markers: app/assets/x.css  0 -> 1')
    expect(r.out).toContain('markers: scripts/x.py  0 -> 1')
  })

  it('asks for --init when a rule has no baseline, and --init never raises an existing rule', async () => {
    const d = tree({ 'server/a.ts': `// ${MARK} x\n${DISABLE}\n` }, { suppressions: {} })
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('no counts for: markers')
    expect(await run(d, '--init')).toMatchObject({ code: 0 })
    expect(baselineOf(d)).toEqual(full({ markers: { 'server/a.ts': 1 }, suppressions: {} }))
    expect((await run(d)).code).toBe(1)
  })

  it('holds gate tests to a negative control and a live-scan check', async () => {
    const gate = "import { readFileSync, readdirSync } from 'node:fs'\nfor (const f of readdirSync('src')) readFileSync(f)\n"
    const d = tree(
      {
        'tests/unit/bare.test.ts': `${gate}it('finds no bad lines', () => {})\n`,
        'tests/unit/full.test.ts': `${gate}it('flags a bad line (negative control)', () => {})\nit('finds the files (the scan is live)', () => {})\n`,
        'tests/unit/plain.test.ts': "it('adds', () => {})\n",
      },
      { markers: {}, suppressions: {} },
    )
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('gate-test-negative-control: tests/unit/bare.test.ts  0 -> 1')
    expect(r.out).toContain('gate-test-scan-live: tests/unit/bare.test.ts  0 -> 1')
    expect(r.out).not.toContain('full.test.ts')
    expect(r.out).not.toContain('plain.test.ts')
  })

  it('counts unannotated HOME reads in plugin scripts', async () => {
    const d = tree(
      { 'plugin/scripts/a.mjs': 'const h = process.env.HOME\nconst ok = process.env.HOME // trust-ok: shown to the user only\n' },
      { markers: {}, suppressions: {} },
    )
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('plugin-trust: plugin/scripts/a.mjs  0 -> 1')
  })

  it('refuses an ESLint suppressions file that raises a ceiling set on the base branch', async () => {
    const supp = (n: number) => JSON.stringify({ 'server/a.ts': { 'no-empty': { count: n } } })
    const d = tree({ 'server/a.ts': 'const x = 1\n', 'eslint-suppressions.json': supp(1) }, { markers: {}, suppressions: {} })
    await commitAsBase(d)
    expect(await run(d)).toMatchObject({ code: 0 })
    writeFileSync(join(d, 'eslint-suppressions.json'), supp(2))
    const r = await run(d)
    expect(r.code).toBe(1)
    expect(r.out).toContain('eslint-suppressions.json raises 1 ceiling(s) set on origin/main')
    expect(r.out).toContain('eslint:no-empty: server/a.ts  1 -> 2')
    writeFileSync(join(d, 'eslint-suppressions.json'), JSON.stringify({ 'server/b.ts': { 'no-empty': { count: 1 } } }))
    expect((await run(d)).out).toContain('eslint:no-empty: server/b.ts  0 -> 1')
  })

  it('lets a renamed file take its ESLint suppressions only when the old entry leaves', async () => {
    const d = tree({ 'server/a.ts': 'const x = 1\n', 'eslint-suppressions.json': JSON.stringify({ 'server/a.ts': { 'no-empty': { count: 1 } } }) }, { markers: {}, suppressions: {} })
    await commitAsBase(d)
    rmSync(join(d, 'server/a.ts'))
    writeFileSync(join(d, 'server/b.ts'), 'const x = 1\n')
    writeFileSync(join(d, 'eslint-suppressions.json'), JSON.stringify({ 'server/b.ts': { 'no-empty': { count: 1 } } }))
    expect((await run(d)).out).not.toContain('raises')
    writeFileSync(
      join(d, 'eslint-suppressions.json'),
      JSON.stringify({ 'server/a.ts': { 'no-empty': { count: 1 } }, 'server/b.ts': { 'no-empty': { count: 1 } } }),
    )
    expect((await run(d)).out).toContain('eslint:no-empty: server/b.ts  0 -> 1')
  })

  // why(perf): two whole-repo scans, each parsing every source file; a loaded CI shard takes over the 60s default.
  it('the repository matches its committed baseline (the scan is live)', async () => {
    expect(scan(ROOT).length).toBeGreaterThan(1000)
    expect(gateTestFiles(ROOT).length).toBeGreaterThan(40)
    const r = await run(ROOT)
    expect(r.out).toContain('no count changed')
    expect(r.code).toBe(0)
  }, 240_000)
})

describe('quality-scan counts', () => {
  it('tells a gate test with both checks from one with neither (negative control)', () => {
    expect(gateTestGaps("it('finds nothing bad', () => {})")).toEqual({ negativeControl: 1, scanLive: 1 })
    expect(gateTestGaps("it.each(rows)('flags %s (negative control)', () => {})\ntest('reads the files (the scan is live)', () => {})")).toEqual({ negativeControl: 0, scanLive: 0 })
    expect(gateTestGaps("// a negative control is missing\nconst t = 'the scan is live'")).toEqual({ negativeControl: 1, scanLive: 1 })
    expect(gateTestGaps("const fixture = \"it('x (negative control)', f)\"\n// test('y (the scan is live)', f)")).toEqual({ negativeControl: 1, scanLive: 1 })
    expect(gateTestGaps("describe.skip('s', () => { it('a (negative control)', f) })\nit.skip('b (the scan is live)', f)")).toEqual({ negativeControl: 1, scanLive: 1 })
  })

  it('counts whole comment lines, not trailing comments', () => {
    const ts = ['/**', ' * doc', ' */', 'const a = 1 // trailing', '', '// line', 'const b = 2'].join('\n')
    expect(countLines('x.ts', ts)).toEqual({ lines: 6, comments: 4 })
    const vue = ['<template>', '  <!--', '  note', '  -->', '  <div />', '</template>'].join('\n')
    expect(countLines('x.vue', vue)).toEqual({ lines: 6, comments: 3 })
    expect(countLines('x.sql', '-- why\nSELECT 1;\n')).toEqual({ lines: 2, comments: 1 })
    expect(countLines('x.sh', '#!/bin/bash\n# why\necho hi\n')).toEqual({ lines: 3, comments: 1 })
    expect(countLines('x.ps1', '<#\n.SYNOPSIS\n#>\n# why\nWrite-Output 1\n')).toEqual({ lines: 5, comments: 4 })
    expect(countLines('x.css', '/* why */\n.a { color: red; }\n')).toEqual({ lines: 2, comments: 1 })
  })

  it('counts upper-case markers and the one-word work-around, and every suppression form', () => {
    expect(countMarkers(`// ${MARK}: a\n// ${MARK.toLowerCase()} b\n// a Work` + 'around here')).toBe(2)
    const sups = [DISABLE, '/* eslint-' + 'disable */', '// eslint-' + 'disable-line', TS_IGNORE, '// @ts-' + 'expect-error', '// @ts-' + 'nocheck']
    expect(countSuppressions(sups.join('\n'))).toBe(6)
    expect(countSuppressions('// eslint-' + 'enable')).toBe(0)
  })

  it('a marker or suppression naming its issue on the line is tracked, and leaves the ratchet count', () => {
    const marks = [`// ${MARK}(#123): a`, `// ${MARK}: #45 a`, `// a work` + 'around #9 for x']
    expect(countMarkers(marks.join('\n'))).toBe(0)
    expect(countTrackedMarkers(marks.join('\n'))).toBe(3)
    expect(countMarkers(`// #12 ${MARK}: a\n// ${MARK}: a\n// #12`)).toBe(2)
    const sups = [`${DISABLE} -- #123 why`, '/* eslint-' + 'disable no-console -- #7 */', `${TS_IGNORE} #8 why`, '// @ts-' + 'expect-error #9', `${DISABLE} --\t#10 why`, `${DISABLE} --- #11`]
    expect(countSuppressions(sups.join('\n'))).toBe(0)
    expect(countTrackedSuppressions(sups.join('\n'))).toBe(6)
  })

  it('an untracked form still counts (negative control)', () => {
    expect(countSuppressions('// eslint-' + 'disable-next-line no-console #123')).toBe(1)
    expect(countSuppressions(`${DISABLE} -- why, no issue`)).toBe(1)
    expect(countSuppressions(`${TS_IGNORE} why`)).toBe(1)
    expect(countMarkers(`// ${MARK}(123)`)).toBe(1)
    expect(countMarkers(`/* ${MARK} fix */ .x { color: #123 }`)).toBe(1)
    expect(countMarkers(`// ${MARK}: see #45`)).toBe(1)
    expect(countSuppressions('/* eslint-' + 'disable no-console */ const x = " -- #123"')).toBe(1)
    expect(countSuppressions(`${DISABLE} -- why, see #123`)).toBe(1)
  })

  it('in a type test (*.test-d.ts) an expect-error is the assertion, not a suppression; other directives still count', () => {
    const EXPECT = '// @ts-' + 'expect-error a §B clamp must not be accepted'
    expect(countSuppressions(EXPECT, 'tests/unit/server/x.test-d.ts')).toBe(0)
    expect(countSuppressions(EXPECT, 'tests/unit/server/x.test.ts')).toBe(1)
    expect(countSuppressions(EXPECT)).toBe(1)
    expect(countSuppressions(`${TS_IGNORE} why`, 'tests/unit/server/x.test-d.ts')).toBe(1)
    expect(countSuppressions(`${DISABLE} -- why`, 'tests/unit/server/x.test-d.ts')).toBe(1)
    expect(countSuppressions('<!-- eslint-' + 'disable-next-line vue/no-v-html --> <p> -- #123 </p>')).toBe(1)
    expect(countMarkers(`<# ${MARK} #> Write-Output '#12'`)).toBe(1)
    expect(countTrackedSuppressions('<!-- eslint-' + 'disable-next-line vue/no-v-html -- #123 why -->')).toBe(1)
    expect(countSuppressions(`${TS_IGNORE} why #8`)).toBe(1)
    expect(countTrackedSuppressions(`${DISABLE}\n${TS_IGNORE}`)).toBe(0)
  })

  it('the ratchet lets a tracked suppression in and refuses an untracked one', async () => {
    const ok = tree({ 'server/a.ts': `${DISABLE} -- #123 why\nconsole.log(1)\n` }, { markers: {}, suppressions: {} })
    expect((await run(ok)).code).toBe(0)
    rmSync(ok, { recursive: true, force: true })
    const bad = tree({ 'server/a.ts': `${DISABLE}\nconsole.log(1)\n` }, { markers: {}, suppressions: {} })
    const r = await run(bad)
    expect(r.code).toBe(1)
    expect(r.out).toContain('#123')
  })
})
