// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { classify } from '../../../scripts/check-comment-emit.mjs'

describe('check-comment-emit classify', () => {
  it('reads a removed script comment as identical output', () => {
    expect(classify('a.ts', '// note\nexport const a: number = 1 /* x */\n', 'export const a: number = 1\n')).toBe('identical')
  })

  it('reads a removed SQL comment inside a sql template as the same syntax tree', () => {
    const before = 'export const q = sql`\n  -- pick one\n  select 1 -- trailing\n`\n'
    const after = 'export const q = sql`\n  select 1\n`\n'
    expect(classify('a.ts', before, after)).toBe('same AST')
  })

  it('reads a line rejoined after a removed comment as the same syntax tree', () => {
    const before = 'export const f = (x) =>\n  x\n    ? // why\n      g()\n    : 0\n'
    const after = 'export const f = (x) =>\n  x\n    ? g()\n    : 0\n'
    expect(classify('a.ts', before, after)).not.toBe('differs')
  })

  it('reads a removed Vue template comment as identical output', () => {
    const vue = '<template>\n  <!-- a -->\n  <div>{{ n }}</div>\n</template>\n<script setup lang="ts">\n// b\nconst n = 1\n</script>\n'
    expect(classify('a.vue', vue, vue.replace('  <!-- a -->\n', '').replace('// b\n', ''))).toBe('identical')
  })

  it('flags a code change (negative control)', () => {
    expect(classify('a.ts', 'export const a = 1\n', 'export const a = 2\n')).toBe('differs')
  })

  it('flags a removed comment that changes semicolon insertion (negative control)', () => {
    const before = 'export function f() {\n  return /*\n */ 1\n}\n'
    const after = 'export function f() {\n  return 1\n}\n'
    expect(classify('a.ts', before, after)).toBe('differs')
  })

  it('flags a dash sequence removed from a non-SQL template (negative control)', () => {
    expect(classify('a.ts', 'export const s = `a -- b`\n', 'export const s = `a`\n')).toBe('differs')
  })

  it('flags a changed SQL statement next to a removed SQL comment (negative control)', () => {
    const before = 'export const q = sql`\n  -- pick one\n  select 1\n`\n'
    expect(classify('a.ts', before, 'export const q = sql`\n  select 2\n`\n')).toBe('differs')
  })

  it('flags a changed Vue template (negative control)', () => {
    const vue = '<template>\n  <div>{{ n }}</div>\n</template>\n'
    expect(classify('a.vue', vue, vue.replaceAll('div', 'span'))).toBe('differs')
  })

  it('flags a removed scoped attribute and a changed template src (negative controls)', () => {
    const vue = '<template>\n  <div />\n</template>\n<style scoped>\n.a { color: red; }\n</style>\n'
    expect(classify('a.vue', vue, vue.replace('<style scoped>', '<style>'))).toBe('differs')
    const src = '<template src="./a.html"></template>\n'
    expect(classify('a.vue', src, src.replace('a.html', 'b.html'))).toBe('differs')
  })

  it('refuses source that does not compile (negative control)', () => {
    expect(() => classify('a.ts', 'export const a = 1\n', 'export const a = 1 )\n')).toThrow()
  })

  it('keeps dashes inside SQL escape strings and digit dollar tags (negative controls)', () => {
    const esc = "export const q = sql`select E'abc\\\\'--one'`\n"
    expect(classify('a.ts', esc, esc.replace('--one', '--two'))).toBe('differs')
    const tag = 'export const q = sql`select $tag1$--one$tag1$`\n'
    expect(classify('a.ts', tag, tag.replace('--one', '--two'))).toBe('differs')
    const long = `$${'a'.repeat(63)}$`
    const longTag = `export const q = sql\`select ${long}--one${long}\`\n`
    expect(classify('a.ts', longTag, longTag.replace('--one', '--two'))).toBe('differs')
  })

  it('flags a changed Vue style (negative control)', () => {
    const vue = '<template>\n  <div />\n</template>\n<style scoped>\n.a { color: red; }\n</style>\n'
    expect(classify('a.vue', vue, vue.replace('red', 'blue'))).toBe('differs')
  })

  it('flags a SQL block comment removed between touching tokens (negative control)', () => {
    expect(classify('a.ts', 'export const q = sql`select/* why */1`\n', 'export const q = sql`select1`\n')).toBe('differs')
  })
})
