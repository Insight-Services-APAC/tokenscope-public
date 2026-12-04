// @ts-check
/**
 * Flags a `catch` clause whose whole body is one `return` of an "empty" value
 * (null, undefined, false, 0, '', [], {} or a bare `return;`). The failure is
 * then indistinguishable from a genuine empty result.
 */

const ABSENT_OK = /\babsent-ok:\s*\S/

/**
 * @param {any} arg
 * @returns {boolean}
 */
function isEmptyValue(arg) {
  if (arg === null || arg === undefined) return true
  switch (arg.type) {
    case 'Literal':
      return arg.value === null || arg.value === false || arg.value === 0 || arg.value === ''
    case 'Identifier':
      return arg.name === 'undefined'
    case 'ArrayExpression':
      return arg.elements.length === 0
    case 'ObjectExpression':
      return arg.properties.length === 0
    case 'UnaryExpression':
      return arg.operator === 'void' && arg.argument.type === 'Literal'
    case 'TemplateLiteral':
      return arg.expressions.length === 0 && arg.quasis.every((/** @type {any} */ q) => q.value.cooked === '')
    default:
      return false
  }
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a catch clause that only returns an empty value (null, undefined, false, 0, empty string, array or object) without saying why absence is correct.',
    },
    schema: [],
    messages: {
      collapsed:
        'This catch turns an error into "nothing": a failure will show up as an empty or zero result. ' +
        'Rethrow, return an explicit error state, or say why absence is correct with `// absent-ok: <why>` inside the catch or on the line before it.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode
    return {
      CatchClause(node) {
        const body = node.body.body
        if (body.length !== 1 || body[0].type !== 'ReturnStatement') return
        if (!isEmptyValue(body[0].argument)) return

        const catchLine = node.loc?.start.line ?? 0
        const [start, end] = node.range ?? [0, 0]
        const exempt = sourceCode.getAllComments().some((c) => {
          if (!ABSENT_OK.test(c.value)) return false
          const r = c.range ?? [0, 0]
          const inside = r[0] >= start && r[1] <= end
          const before = (c.loc?.end.line ?? -1) === catchLine - 1
          return inside || before
        })
        if (exempt) return
        context.report({ node, messageId: 'collapsed' })
      },
    }
  },
}
