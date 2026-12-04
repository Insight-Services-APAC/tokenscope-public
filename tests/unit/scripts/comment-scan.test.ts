// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { countUntaggedComments } from '../../../scripts/lib/comment-scan.mjs'
import { compare } from '../../../scripts/check-comment-only.mjs'

const count = (file: string, text: string): number => countUntaggedComments(file, text)
const TAG = ['TO', 'DO'].join('')
const DISABLE = '// eslint-' + 'disable-next-line no-console'

describe('countUntaggedComments', () => {
  it.each([
    ['a trailing line comment', 'a.ts', 'const x = 1 // note\n', 1],
    ['consecutive line comments, line by line', 'a.ts', '// one\n// two\nconst x = 1\n', 2],
    ['a doc block, every line', 'a.ts', '/**\n * Doc.\n */\nexport const x = 1\n', 3],
    ['a SQL comment in a template, whole-line and trailing', 'a.ts', 'const q = sql`\n  -- latest\n  select 1 -- why\n`\n', 2],
    ['a Vue template comment and a script comment', 'a.vue', '<template>\n  <!-- note -->\n  <div/>\n</template>\n<script setup lang="ts">\n// x\nconst a = 1\n</script>\n', 2],
    ['a SQL file', 'x.sql', '-- a\n-- b\nselect 1;\n', 2],
    ['a SQL comment with no space after the dashes', 'a.ts', 'const q = sql`\n  --note\n  select 1\n`\n', 1],
    ['a SQL why block over three lines, every line', 'a.ts', 'const q = sql`\n  -- why(perf): a\n  -- b\n  -- c\n  -- d\n  select 1\n`\n', 4],
    ['a shell comment, but not a heredoc line', 'x.sh', '# note\ncat <<EOF\n# data\nEOF\n', 1],
  ])('counts %s', (_what, file, text, want) => {
    expect(count(file, text)).toBe(want)
  })

  it.each([
    ['a tagged why', '// why(security): the session id is never logged\nconst x = 1\n'],
    ['a tagged why of three lines', '// why(rls): a\n// b\n// c\nconst x = 1\n'],
    ['a lint directive', `${DISABLE}\nconsole.log(1)\n`],
    ['a tracked marker', `// ${TAG}(#806): build it\nconst x = 1\n`],
    ['a shebang', '#!/usr/bin/env node\nconst x = 1\n'],
    ['a test-environment pragma', '// @vitest-environment happy-dom\nconst x = 1\n'],
    ['// inside a string or a regex', "const u = 'http://x'\nconst r = /\\/\\//\n"],
    ['a SQL why block of three lines', 'const q = sql`\n  -- why(perf): a\n  -- b\n  -- c\n  select 1\n`\n'],
    ['dashes in a template that is not SQL', 'const s = `\n-- not a comment\n`\n'],
    ['an invariant why', '// why(invariant): lock the device row first\nconst x = 1\n'],
  ])('does not count %s', (_what, text) => {
    expect(count('a.ts', text)).toBe(0)
  })

  it.each([
    ['an unknown tag', '// why(style): no\nconst x = 1\n', 1],
    ['a why over three lines', '// why(perf): a\n// b\n// c\n// d\nconst x = 1\n', 4],
    ['a why with an issue number', '// why(perf): see #123\nconst x = 1\n', 1],
    ['a why with a date', '// why(provider): since 2026-06-11\nconst x = 1\n', 1],
    ['a why telling history', '// why(perf): this used to be slow\nconst x = 1\n', 1],
    ['prose that starts with a directive word', '// global cards only for the org-wide roles\nconst x = 1\n', 1],
    ['prose that names a directive', '// never permit eslint-' + 'disable here\nconst x = 1\n', 1],
    ['a marker with no issue', `// ${TAG}: later\nconst x = 1\n`, 1],
  ])('counts a comment that only looks tagged: %s (negative control)', (_what, text, want) => {
    expect(count('a.ts', text)).toBe(want)
  })

  it('does not count comment syntax inside CSS or SQL strings, or Vue attributes', () => {
    expect(count('x.css', 'a { content: "/* no */"; }\n')).toBe(0)
    expect(count('x.sql', "select 'a -- no';\n")).toBe(0)
    expect(count('a.vue', '<template>\n  <div title="<!-- no -->"/>\n</template>\n')).toBe(0)
  })

  it('skips applied migrations and generated files', () => {
    expect(count('drizzle/migrations/0001_x.sql', '-- applied\nselect 1;\n')).toBe(0)
    expect(count('server/utils/x.gen.ts', '// generated\nexport const a = 1\n')).toBe(0)
  })
})

describe('check-comment-only compare', () => {
  const before = "// why it is\nimport x from 'y'\n/** doc */\nexport const a = sql`\n  -- pick\n  select 1\n`\n"

  it('accepts a change to comments alone, SQL comments in templates included', () => {
    const after = "import x from 'y'\nexport const a = sql`\n  select 1\n`\n"
    expect(compare('a.ts', before, after)).toBeNull()
  })

  it('accepts a comment removed from inside an expression, whatever the line breaks around it', () => {
    expect(compare('a.ts', 'const x = c\n  ? // note\n    f()\n  : 1\n', 'const x = c\n  ? f()\n  : 1\n')).toBeNull()
  })

  it('refuses whitespace changed inside a string (negative control)', () => {
    expect(compare('a.ts', "const s = 'a  b'\n", "const s = 'a b'\n")).toBe('code changed')
  })

  it('refuses a code change (negative control)', () => {
    expect(compare('a.ts', before, before.replace('select 1', 'select 2'))).toBe('code changed')
  })

  it('refuses a removed directive comment (negative control)', () => {
    const withPragma = `// @vitest-environment happy-dom\n${before}`
    expect(compare('a.ts', withPragma, before)).toBe('a directive comment changed')
  })

  it('refuses new, deleted and applied-migration files', () => {
    expect(compare('a.ts', null, before)).toBe('new file')
    expect(compare('a.ts', before, null)).toBe('deleted file')
    expect(compare('drizzle/migrations/0001_x.sql', '-- a\nselect 1;\n', 'select 1;\n')).toMatch(/applied migration/)
  })

  it.each([
    ['dashes in a template that is not SQL', 'a.ts', 'const s = `\n-- old\n`\n', 'const s = `\n-- new\n`\n'],
    ['dashes in JSX text', 'a.tsx', 'const e = <p>value -- old</p>\n', 'const e = <p>value -- new</p>\n'],
    ['a SQL string', 'a.ts', "const q = sql`select 'a -- old'`\n", "const q = sql`select 'a -- new'`\n"],
    ['a SQL file string', 'x.sql', "select 'a -- old';\n", "select 'a -- new';\n"],
    ['a CSS string', 'x.css', 'a { content: "/* old */"; }\n', 'a { content: "/* new */"; }\n'],
    ['Python indentation', 'x.py', 'if a:\n    b()\nc()\n', 'if a:\n    b()\n    c()\n'],
    ['a shell heredoc line', 'x.sh', 'cat <<EOF\n# old\nEOF\n', 'cat <<EOF\nEOF\n'],
    ['a Vue attribute', 'a.vue', '<template>\n  <div title="<!-- old -->"/>\n</template>\n', '<template>\n  <div title="<!-- new -->"/>\n</template>\n'],
    ['Vue pre text', 'a.vue', '<template>\n  <pre>  a</pre>\n</template>\n', '<template>\n  <pre> a</pre>\n</template>\n'],
    ['a Vue custom block', 'a.vue', '<template><div/></template>\n<i18n>{"x":"old"}</i18n>\n', '<template><div/></template>\n<i18n>{"x":"new"}</i18n>\n'],
    ['a Vue template lang', 'a.vue', '<template lang="html"><div/></template>\n', '<template lang="pug"><div/></template>\n'],
  ])('refuses a change to %s (negative control)', (_what, file, before, after) => {
    expect(compare(file, before, after)).toBe('code changed')
  })

  it('refuses a removed Vue template directive comment (negative control)', () => {
    const directive = '  <!-- eslint-' + 'disable-next-line vue/no-v-html -->\n'
    const body = '  <div v-html="h"/>\n'
    expect(compare('a.vue', `<template>\n${directive}${body}</template>\n`, `<template>\n${body}</template>\n`)).toBe(
      'a directive comment changed',
    )
  })

  it('accepts comments removed from SQL, CSS, shell and Python files', () => {
    expect(compare('x.sql', '-- a\nselect 1; -- b\n', 'select 1;\n')).toBeNull()
    expect(compare('x.css', '/* a */\na { b: c; }\n', 'a { b: c; }\n')).toBeNull()
    expect(compare('x.sh', '#!/bin/sh\n# a\necho 1\n', '#!/bin/sh\necho 1\n')).toBeNull()
    expect(compare('x.py', '# a\nif a:\n    # b\n    c()\n', 'if a:\n    c()\n')).toBeNull()
  })

  it('reads Vue templates and scripts', () => {
    const vue = '<template>\n  <!-- a -->\n  <div>{{ n }}</div>\n</template>\n<script setup lang="ts">\n// b\nconst n = 1\n</script>\n'
    expect(compare('a.vue', vue, vue.replace('  <!-- a -->\n', '').replace('// b\n', ''))).toBeNull()
    expect(compare('a.vue', vue, vue.replace('const n = 1', 'const n = 2'))).toBe('code changed')
  })

  it('flags a SQL block comment removed between touching tokens (negative control)', () => {
    const sql = (body: string) => `export const q = sql\`${body}\`\n`
    expect(compare('a.ts', sql('select/* why */1'), sql('select1'))).toBe('code changed')
    expect(compare('a.ts', sql('select/* why */1'), sql('select 1'))).toBeNull()
    expect(compare('x.sql', 'select/* a */1;\n', 'select1;\n')).toBe('code changed')
  })

  it('flags an unchanged directive moved to another statement (negative control)', () => {
    const d = `// ${'eslint'}-disable-next-line no-console\n`
    const ts = `${d}console.log(1)\nconsole.log(2)\n`
    expect(compare('a.ts', ts, `console.log(1)\n${d}console.log(2)\n`)).toBe('a directive comment changed')
    expect(compare('a.ts', `// note\n${ts}`, ts)).toBeNull()
    const sh = '# prettier-ignore\necho $a\necho $b\n'
    expect(compare('x.sh', sh, 'echo $a\n# prettier-ignore\necho $b\n')).toBe('a directive comment changed')
    const css = '/* prettier-ignore */\na { b: c; }\nd { e: f; }\n'
    expect(compare('x.css', css, 'a { b: c; }\n/* prettier-ignore */\nd { e: f; }\n')).toBe(
      'a directive comment changed',
    )
  })

  it('flags a directive moved between Vue blocks (negative control)', () => {
    const d = `// @${'ts'}-expect-error\n`
    const vue = (a: string, b: string) =>
      `<script lang="ts">\n${a}const a: string = 1\n</script>\n<script setup lang="ts">\n${b}const b: number = 2\n</script>\n`
    expect(compare('a.vue', vue(d, ''), vue('', d))).toBe('a directive comment changed')
  })

  it('keeps shell lines inside a multi-line quote as code (negative control)', () => {
    const before = "printf '%s\\n' 'alpha\n# payload\nomega'\n"
    expect(compare('x.sh', before, "printf '%s\\n' 'alpha\nomega'\n")).toBe('code changed')
    expect(compare('x.sh', "echo it # don't\n# a\necho 2\n", "echo it # don't\necho 2\n")).toBeNull()
  })

  it('accepts a multi-line SQL block comment removed between touching tokens', () => {
    expect(compare('x.sql', 'select/* explanation\n*/1;\n', 'select 1;\n')).toBeNull()
  })
})
