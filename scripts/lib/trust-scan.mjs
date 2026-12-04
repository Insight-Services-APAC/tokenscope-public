import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import ts from 'typescript'

export const TRUST_DIRS = ['plugin/scripts', 'plugin/hooks', 'copilot-plugin/scripts', 'copilot-plugin/hooks', 'copilot-plugin/extensions']
const EXTENSIONS = new Set(['.mjs', '.js', '.ts', '.cjs'])
const OS_MODULES = new Set(['os', 'node:os'])
const EXEMPT_RE = /\/\/\s*(?:trust-ok|homedir-ok):\s*\S/

const envVarKind = (name) => {
  if (name === 'HOME' || name === 'USERPROFILE') return 'home-env'
  if (name.toLowerCase() === 'systemroot') return 'systemroot'
  return null
}

export function trustFindings(sourceText, fileName) {
  const kind = /\.(ts|mts|cts)$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, kind)
  const lines = sourceText.split('\n')

  const envAliases = new Set(['env'])
  const osNamespaces = new Set(['os'])
  const homedirFns = new Set()
  const userInfoFns = new Set()

  const isRequireOs = (n) =>
    n && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'require' && n.arguments.length === 1 && ts.isStringLiteralLike(n.arguments[0]) && OS_MODULES.has(n.arguments[0].text)
  const isEnvObject = (e) => {
    if (ts.isParenthesizedExpression(e)) return isEnvObject(e.expression)
    if (ts.isIdentifier(e)) return envAliases.has(e.text)
    if (ts.isPropertyAccessExpression(e)) return e.name.text === 'env'
    return ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) && e.argumentExpression.text === 'env'
  }

  const bindings = []
  const collect = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier) && OS_MODULES.has(n.moduleSpecifier.text)) {
      const c = n.importClause
      if (c?.name) osNamespaces.add(c.name.text)
      const nb = c?.namedBindings
      if (nb && ts.isNamespaceImport(nb)) osNamespaces.add(nb.name.text)
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          const imported = (el.propertyName ?? el.name).text
          if (imported === 'homedir') homedirFns.add(el.name.text)
          if (imported === 'userInfo') userInfoFns.add(el.name.text)
        }
      }
    }
    if (ts.isVariableDeclaration(n) && n.initializer) bindings.push(n)
    ts.forEachChild(n, collect)
  }
  collect(sf)
  for (let pass = 0; pass < 3; pass++) {
    for (const d of bindings) {
      const init = d.initializer
      if (ts.isIdentifier(d.name)) {
        if (isRequireOs(init)) osNamespaces.add(d.name.text)
        else if (isEnvObject(init)) envAliases.add(d.name.text)
      } else if (ts.isObjectBindingPattern(d.name) && isRequireOs(init)) {
        for (const el of d.name.elements) {
          const prop = (el.propertyName ?? el.name).text
          if (ts.isIdentifier(el.name) && prop === 'homedir') homedirFns.add(el.name.text)
          if (ts.isIdentifier(el.name) && prop === 'userInfo') userInfoFns.add(el.name.text)
        }
      }
    }
  }

  const found = []
  const exemptLines = new Set()
  const noteComments = (ranges) => {
    for (const r of ranges ?? []) {
      if (r.kind === ts.SyntaxKind.SingleLineCommentTrivia && EXEMPT_RE.test(sourceText.slice(r.pos, r.end))) {
        exemptLines.add(sf.getLineAndCharacterOfPosition(r.pos).line + 1)
      }
    }
  }
  const gatherComments = (n) => {
    noteComments(ts.getLeadingCommentRanges(sourceText, n.getFullStart()))
    noteComments(ts.getTrailingCommentRanges(sourceText, n.getEnd()))
    for (const c of n.getChildren(sf)) gatherComments(c)
  }
  gatherComments(sf)
  const add = (node, kindName) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    if (exemptLines.has(line) || exemptLines.has(line - 1)) return
    found.push({ line, kind: kindName, text: (lines[line - 1] ?? '').trim() })
  }

  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && isEnvObject(n.expression)) {
      const k = envVarKind(n.name.text)
      if (k) add(n, k)
    } else if (ts.isElementAccessExpression(n) && isEnvObject(n.expression) && ts.isStringLiteralLike(n.argumentExpression)) {
      const k = envVarKind(n.argumentExpression.text)
      if (k) add(n, k)
    } else if (ts.isVariableDeclaration(n) && n.initializer && ts.isObjectBindingPattern(n.name) && isEnvObject(n.initializer)) {
      for (const el of n.name.elements) {
        let prop = el.propertyName ?? el.name
        if (ts.isComputedPropertyName(prop)) prop = prop.expression
        const k = ts.isIdentifier(prop) || ts.isStringLiteralLike(prop) ? envVarKind(prop.text) : null
        if (k) add(el, k)
      }
    } else if (ts.isCallExpression(n)) {
      const f = n.expression
      if (ts.isIdentifier(f)) {
        if (homedirFns.has(f.text)) add(n, 'homedir')
        else if (userInfoFns.has(f.text)) add(n, 'userinfo')
      } else if (ts.isPropertyAccessExpression(f)) {
        if (f.name.text === 'homedir') add(n, 'homedir')
        else if (f.name.text === 'userInfo' && ts.isIdentifier(f.expression) && osNamespaces.has(f.expression.text)) add(n, 'userinfo')
      } else if (ts.isElementAccessExpression(f) && ts.isStringLiteralLike(f.argumentExpression)) {
        if (f.argumentExpression.text === 'homedir') add(n, 'homedir')
        else if (f.argumentExpression.text === 'userInfo' && ts.isIdentifier(f.expression) && osNamespaces.has(f.expression.text)) add(n, 'userinfo')
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found.sort((a, b) => a.line - b.line)
}

function walk(dir, out) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (EXTENSIONS.has(extname(name))) out.push(p)
  }
}

export function trustFiles(root) {
  const out = []
  for (const d of TRUST_DIRS) walk(join(root, d), out)
  return out.map((f) => relative(root, f).split(sep).join('/')).sort()
}

export function trustCounts(root) {
  const counts = {}
  for (const rel of trustFiles(root)) {
    const n = trustFindings(readFileSync(join(root, rel), 'utf8'), rel).length
    if (n > 0) counts[rel] = n
  }
  return counts
}
