import { RuleTester, type Rule } from 'eslint'
import { describe, it } from 'vitest'
import rule from '../../../eslint-rules/bounded-array-bind.mjs'

RuleTester.describe = describe
RuleTester.it = it
RuleTester.itOnly = it.only

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'module' } })

tester.run('bounded-array-bind', rule as unknown as Rule.RuleModule, {
  valid: [
    { name: 'array literal is fixed size', code: 'sql.join([sql`a`, sql`b`], sql`, `)' },
    { name: 'other join is not drizzle', code: 'path.join(ids.map(String))' },
    { name: 'sql.param as one parameter', code: 'sql`x = ANY(${sql.param(ids)}::uuid[])`' },
    { name: 'same-line bounded-by', code: 'sql.join(tools.map((t) => sql`${t}`), sql`, `) // bounded-by: TOOL_ENUM' },
    { name: 'previous-line bounded-by', code: '// bounded-by: MAX_IDS\nconst x = sql.join(ids.map((i) => sql`${i}`), sql`, `)' },
    {
      name: 'comment above a multi-line call',
      code: 'const q = sql`a IN (${\n  // bounded-by: fixed enum\n  sql.join(\n    xs.map((x) => sql`${x}`),\n    sql`, `,\n  )})`',
    },
    { name: 'fragment identifier is not flagged', code: 'sql.join(sets, sql`, `)' },
    { name: 'identifier fragments mapped', code: 'sql.join(cols.map((c) => sql.identifier(c)), sql`, `)' },
    { name: 'callback uses no parameter value', code: 'sql.join(arms.map(() => sql`x = 1`), sql`, `)' },
    { name: 'param only inside a nested call', code: 'sql.join(xs.map((x) => build(x)), sql`, `)' },
    { name: 'nested sql fragment and identifier', code: 'sql.join(cols.map((c) => sql`${sql.identifier(c)} = 1`), sql`, `)' },
    { name: 'sql.raw interpolation', code: 'sql.join(cols.map((c) => sql`${sql.raw(c)}`), sql`, `)' },
    { name: 'bounded-by on the closing line', code: 'sql.join(\n  ids.map((i) => sql`${i}`),\n  sql`, `,\n) // bounded-by: ENUM' },
    { name: 'bounded-by on a middle line', code: 'sql.join(\n  ids.map((i) => sql`${i}`), // bounded-by: ENUM\n  sql`, `,\n)' },
    { name: 'flatMap array without a bind', code: 'sql.join(xs.flatMap(() => [sql`a`]), sql`, `)' },
    { name: 'call result, not a map', code: 'sql.join(buildParts(), sql`, `)' },
  ],
  invalid: [
    { name: 'wrapped element', code: 'sql.join(ids.map((id) => sql`${String(id)}`), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'flatMap array literal', code: 'sql.join(ids.flatMap((id) => [sql`${id}`]), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'bind nested in a sql fragment', code: 'sql.join(ids.map((id) => sql`a = ${sql`${id}`}`), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'element in a template', code: 'sql.join(ids.map((id) => sql`${id}`), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'cast element', code: 'sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'row fields', code: 'sql.join(rows.map((r) => sql`(${r.a}, ${r.b})`), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'destructured fields', code: 'sql.join(rows.map(({ a, b }) => sql`(${a}, ${b})`), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'bare element', code: 'sql.join(ids.map((id) => id), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'member field returned', code: 'sql.join(rows.map((r) => r.id), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'block body with return', code: 'sql.join(ids.map(function (id) { return sql`${id}` }), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    { name: 'filter then map', code: 'sql.join(ids.filter(Boolean).map((i) => sql`${i}`), sql`, `)', errors: [{ messageId: 'unbounded' }] },
    {
      name: 'multi-line map',
      code: 'sql`a = ANY(ARRAY[${sql.join(\n  couIds.map((id) => sql`${id}::uuid`),\n  sql`, `,\n)}])`',
      errors: [{ messageId: 'unbounded' }],
    },
    {
      name: 'bounded-by too far above',
      code: '// bounded-by: X\n\nconst a = 1\nsql.join(ids.map((i) => sql`${i}`), sql`, `)',
      errors: [{ messageId: 'unbounded' }],
    },
    {
      name: 'comment without a reason does not exempt',
      code: 'sql.join(ids.map((i) => sql`${i}`), sql`, `) // bounded-by:',
      errors: [{ messageId: 'unbounded' }],
    },
  ],
})
