// @ts-check
/**
 * Flags `sql.join(<array>.map(cb))` when `cb` returns its element (or a field of
 * it, or a `sql` template interpolating it): each element becomes its own bind parameter, so an array of unknown size can pass the
 * 65,535-parameter ceiling PostgreSQL enforces on a single statement.
 */

const BOUNDED_BY = /\bbounded-by:\s*\S/

/**
 * Collect every name a parameter pattern binds.
 * @param {any} pat
 * @param {Set<string>} out
 */
function collectNames(pat, out) {
  if (!pat) return
  switch (pat.type) {
    case 'Identifier': out.add(pat.name); break
    case 'AssignmentPattern': collectNames(pat.left, out); break
    case 'RestElement': collectNames(pat.argument, out); break
    case 'ArrayPattern': for (const e of pat.elements) collectNames(e, out); break
    case 'ObjectPattern':
      for (const p of pat.properties) collectNames(p.type === 'Property' ? p.value : p, out)
      break
    default:
  }
}

/**
 * True for an identifier bound by the callback parameters, or a member chain
 * rooted in one (`r.a`, `r.a.b`).
 * @param {any} node
 * @param {Set<string>} names
 * @returns {boolean}
 */
function isParamValue(node, names) {
  let cur = node
  while (cur && cur.type === 'MemberExpression') cur = cur.object
  return !!cur && cur.type === 'Identifier' && names.has(cur.name)
}

/**
 * Does `node` mention one of `names` anywhere inside it?
 * @param {any} node
 * @param {Set<string>} names
 * @returns {boolean}
 */
function references(node, names) {
  if (!node || typeof node.type !== 'string') return false
  if (node.type === 'Identifier') return names.has(node.name)
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue
    if (node.type === 'MemberExpression' && key === 'property' && !node.computed) continue
    if (node.type === 'Property' && key === 'key' && !node.computed) continue
    const v = node[key]
    if (Array.isArray(v)) { if (v.some((c) => references(c, names))) return true }
    else if (v && typeof v === 'object' && references(v, names)) return true
  }
  return false
}

/**
 * @param {any} node
 * @returns {boolean}
 */
function isSqlTemplate(node) {
  return node.type === 'TaggedTemplateExpression' && node.tag.type === 'Identifier' && node.tag.name === 'sql'
}

/**
 * @param {any} node
 * @returns {boolean}
 */
function isSqlFragmentCall(node) {
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'sql' &&
    node.callee.property.type === 'Identifier' &&
    (node.callee.property.name === 'identifier' || node.callee.property.name === 'raw')
  )
}

/**
 * Does an interpolated `${expr}` turn a callback parameter into a bind
 * parameter? A nested `sql` template or `sql.identifier` / `sql.raw` is an SQL
 * fragment, not a value, so only its own interpolations count.
 * @param {any} expr
 * @param {Set<string>} names
 * @returns {boolean}
 */
function interpolationBinds(expr, names) {
  if (isSqlFragmentCall(expr)) return false
  if (isSqlTemplate(expr)) return expr.quasi.expressions.some((/** @type {any} */ e) => interpolationBinds(e, names))
  return references(expr, names)
}

/**
 * True when `expr` is a bare parameter value, a `sql` template that binds one,
 * or an array literal with such an element.
 * @param {any} expr
 * @param {Set<string>} names
 * @returns {boolean}
 */
function bindsElement(expr, names) {
  if (!expr) return false
  if (isParamValue(expr, names)) return true
  if (expr.type === 'ArrayExpression') return expr.elements.some((/** @type {any} */ e) => bindsElement(e, names))
  return isSqlTemplate(expr) && interpolationBinds(expr, names)
}

/**
 * Collect the argument of every `return` in a function body, not descending
 * into nested functions.
 * @param {any} node
 * @param {any[]} out
 */
function collectReturns(node, out) {
  if (!node || typeof node.type !== 'string') return
  if (node.type === 'ReturnStatement') { out.push(node.argument); return }
  if (/Function/.test(node.type)) return
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue
    const v = node[key]
    if (Array.isArray(v)) for (const c of v) collectReturns(c, out)
    else if (v && typeof v === 'object') collectReturns(v, out)
  }
}

/**
 * Is `node` a `<expr>.map(cb)` / `.flatMap(cb)` whose callback turns each
 * element into a bind parameter?
 * @param {any} node
 * @returns {boolean}
 */
function isPerElementBind(node) {
  if (!node || node.type !== 'CallExpression') return false
  const callee = node.callee
  if (callee.type !== 'MemberExpression' || callee.computed) return false
  if (callee.property.type !== 'Identifier' || !['map', 'flatMap'].includes(callee.property.name)) return false
  const cb = node.arguments[0]
  if (!cb || (cb.type !== 'ArrowFunctionExpression' && cb.type !== 'FunctionExpression')) return false
  /** @type {Set<string>} */
  const names = new Set()
  collectNames(cb.params[0], names)
  if (names.size === 0) return false
  if (cb.body.type !== 'BlockStatement') return bindsElement(cb.body, names)
  /** @type {any[]} */
  const returns = []
  collectReturns(cb.body, returns)
  return returns.some((r) => bindsElement(r, names))
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow sql.join over an array of unknown size: one bind parameter per element can exceed the PostgreSQL limit of 65,535.',
    },
    schema: [],
    messages: {
      unbounded:
        'sql.join over an array of unknown size binds one parameter per element, and PostgreSQL stops at 65,535 parameters per statement. ' +
        'Bind the whole array as one parameter with sql.param(arr) and cast it to a typed array (`::uuid[]`, `::text[]`); ' +
        'number arrays go as text[] (arr.map(String)) and are cast afterwards. ' +
        'If the array is bounded by design, say so with a `// bounded-by: <reason or CONSTANT>` comment on the line above the call or on any line the call spans.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode
    return {
      CallExpression(node) {
        const callee = node.callee
        if (
          callee.type !== 'MemberExpression' ||
          callee.computed ||
          callee.object.type !== 'Identifier' ||
          callee.object.name !== 'sql' ||
          callee.property.type !== 'Identifier' ||
          callee.property.name !== 'join'
        ) return
        const arg = node.arguments[0]
        if (!arg || arg.type === 'ArrayExpression') return
        if (!isPerElementBind(arg)) return

        const first = node.loc?.start.line ?? 0
        const last = node.loc?.end.line ?? first
        const exempt = sourceCode.getAllComments().some((c) => {
          if (!BOUNDED_BY.test(c.value)) return false
          const end = c.loc?.end.line ?? 0
          return end >= first - 1 && end <= last
        })
        if (exempt) return
        context.report({ node, messageId: 'unbounded' })
      },
    }
  },
}
