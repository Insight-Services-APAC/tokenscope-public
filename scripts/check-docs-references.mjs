#!/usr/bin/env node
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_DIRS = ['app', 'server', 'shared', 'drizzle', 'infra', 'scripts', 'tools', 'tests', 'docs', 'examples', 'plugin', 'copilot-plugin', '.github']
const CODE_DIRS = ['server', 'shared', 'app', 'drizzle', 'infra', 'scripts', 'plugin', 'copilot-plugin', 'examples', 'tools']
const CODE_FILES = ['nuxt.config.ts', '.env.example', 'entrypoint.sh', 'Dockerfile', 'docker-compose.yml']
const SECRET_VAR = /^(PG_ADMIN_|SESSION_SECRET|HMAC_SESSION_KEY|INTERNAL_WORKER_HMAC_KEY|OIDC_|ENTRA_CLIENT_SECRET|ANTHROPIC_API_KEY|GH_PAT_|GH_APP_KEY_|GITHUB_PAT_|GITHUB_APP_KEY_)[A-Z0-9_]*$/
const DEPLOY_DOCS = ['docs/DEPLOY-AZURE.md', 'examples/github-actions/README.md']
const BICEP_FUNCTIONS = new Set(['readEnvironmentVariable', 'fail', 'resourceGroup', 'subscription'])
const IGNORE = '<!-- docs-check: ignore'

function walk(dir, pred, out = []) {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.output' || e.name === '.nuxt') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, pred, out)
    else if (pred(p)) out.push(p)
  }
  return out
}

export function docFiles(root) {
  const md = (p) => p.endsWith('.md')
  const top = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md'].filter((f) => existsSync(join(root, f)))
  const docs = existsSync(join(root, 'docs'))
    ? readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)
    : []
  const nested = [
    ...walk(join(root, 'docs/wiki'), md),
    ...walk(join(root, 'examples'), md),
    ...walk(join(root, 'plugin/commands'), md),
    ...walk(join(root, 'copilot-plugin/skills'), (p) => p.endsWith('SKILL.md')),
    ...walk(join(root, 'infra/parameters'), (p) => /example-.*\.bicepparam$/.test(p)),
  ].map((p) => relative(root, p).split(sep).join('/'))
  const extra = ['plugin/README.md', 'tests/deploy/README.md'].filter((f) => existsSync(join(root, f)))
  const isInternal = internalOnly(root)
  return [...new Set([...top, ...docs, ...nested, ...extra])].filter((f) => !isInternal(f)).sort()
}

function internalOnly(root) {
  const listFile = join(root, 'tools/publish/internal-only-paths.txt')
  const internal = existsSync(listFile)
    ? readFileSync(listFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    : []
  return (f) => internal.some((pre) => f === pre || f.startsWith(pre.endsWith('/') ? pre : `${pre}/`))
}

export function buildContext(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const main = existsSync(join(root, 'infra/main.bicep')) ? readFileSync(join(root, 'infra/main.bicep'), 'utf8') : ''
  const bicepNames = new Set([...main.matchAll(/^(?:param|output)\s+([A-Za-z0-9_]+)/gm)].map((m) => m[1]))
  const codeText = [
    ...CODE_DIRS.flatMap((d) => walk(join(root, d), (p) => /\.(ts|mjs|js|vue|sh|bicep|bicepparam|yml|yaml|json|py)$/.test(p))),
    ...CODE_FILES.map((f) => join(root, f)).filter((f) => existsSync(f)),
  ].map((f) => readFileSync(f, 'utf8')).join('\n')
  const readsEnv = new Set(
    walk(join(root, 'infra/parameters'), (p) => /example-.*\.bicepparam$/.test(p))
      .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/readEnvironmentVariable\('([A-Z0-9_]+)'/g)])
      .map((m) => m[1]),
  )
  const containerApp = existsSync(join(root, 'infra/modules/container-app.bicep'))
    ? readFileSync(join(root, 'infra/modules/container-app.bicep'), 'utf8')
    : ''
  const wiredKeys = new Set([...containerApp.matchAll(/'(NUXT_(?:ANTHROPIC_KEY|GITHUB_PAT|GITHUB_APP_KEY)_[A-Z0-9_]+)'/g)].map((m) => m[1]))
  return { scripts: new Set(Object.keys(pkg.scripts ?? {})), bicepNames, codeText, readsEnv, wiredKeys }
}

function cleanPath(raw) {
  return raw.replace(/[#§].*$/, '').replace(/:\d+(-\d+)?$/, '').replace(/[.,;:)]+$/, '')
}

export function checkDoc(root, file, ctx) {
  const text = readFileSync(join(root, file), 'utf8')
  const problems = []
  const lines = text.split('\n')
  const isDeployDoc = DEPLOY_DOCS.includes(file)
  const exists = (p) => existsSync(join(root, p)) || existsSync(join(root, dirname(file), p))
  lines.forEach((line, i) => {
    const n = i + 1
    if (line.includes(IGNORE) || (i > 0 && lines[i - 1].includes(IGNORE))) return
    for (const m of line.matchAll(/npm run (?:-s )?([a-z0-9][a-z0-9:_-]*)(\*)?/g)) {
      if (m[2]) continue
      if (!ctx.scripts.has(m[1])) problems.push({ line: n, message: `npm script "${m[1]}" does not exist` })
    }
    for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1]
      if (/^(https?:|mailto:|#)/.test(target) || target.includes('<')) continue
      const p = cleanPath(target.split('#')[0])
      if (!p) continue
      if (!existsSync(resolve(join(root, dirname(file)), p))) problems.push({ line: n, message: `link target "${target}" does not exist` })
    }
    for (const m of line.matchAll(/`([^`\n]+)`/g)) {
      const tok = m[1].trim()
      const pm = tok.match(/^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*<>{}-]+)+\/?)/)
      if (pm && REPO_DIRS.includes(pm[1].split('/')[0]) && !/[<*{$]|\.\.\./.test(pm[1]) && !tok.includes(' ')) {
        const p = cleanPath(pm[1])
        if (!p.endsWith('_') && !exists(p)) problems.push({ line: n, message: `path "${p}" does not exist` })
      }
      for (const v of tok.matchAll(/\b((?:NUXT|TOKENSCOPE)_[A-Z0-9_]+)\b/g)) {
        if (!v[1].endsWith('_') && !new RegExp(`\\b${v[1]}\\b`).test(ctx.codeText)) {
          problems.push({ line: n, message: `variable ${v[1]} is not mentioned anywhere in the code or config` })
        }
      }
      if (!isDeployDoc) continue
      if (SECRET_VAR.test(tok) && !tok.startsWith('GITHUB_') && !ctx.readsEnv.has(tok)) {
        problems.push({ line: n, message: `secrets variable ${tok} is not read by the example parameter files` })
      }
      const assign = tok.match(/^([a-z][A-Za-z0-9]+)\s*=/)
      const bare = tok.match(/^([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)$/)
      const name = (assign ?? bare)?.[1]
      if (name && !BICEP_FUNCTIONS.has(name) && !ctx.bicepNames.has(name)) problems.push({ line: n, message: `"${name}" is not a parameter or output of infra/main.bicep` })
    }
    if (isDeployDoc) {
      const joined = `${line} ${lines[i + 1] ?? ''}`.replace(/\s+/g, ' ')
      const creds = [...joined.matchAll(/credential name `([a-z0-9-]+)`/g)]
        .filter((m) => m.index < line.replace(/\s+/g, ' ').length)
        .map((m) => m[1])
      const row = line.match(/^\s*\|\s*`((?:GH_PAT|GH_APP_KEY)_[A-Z0-9_]+)`[^|]*\|\s*`([a-z0-9-]+)`\s*\|/)
      if (row) creds.push(row[2])
      for (const c of creds) {
        const up = c.toUpperCase().replace(/-/g, '_')
        const keys = [`NUXT_ANTHROPIC_KEY_${up}`, `NUXT_GITHUB_PAT_${up}`, `NUXT_GITHUB_APP_KEY_${up}`]
        if (!keys.some((k) => ctx.wiredKeys.has(k))) {
          problems.push({ line: n, message: `credential name "${c}" maps to no key the template wires (${keys[0]} / ${keys[1]})` })
        }
      }
    }
  })
  return problems
}

export function checkWorkflows(root, ctx) {
  return walk(join(root, 'examples'), (p) => /\.ya?ml$/.test(p)).flatMap((f) => {
    const file = relative(root, f).split(sep).join('/')
    return readFileSync(f, 'utf8').split('\n').flatMap((line, i) =>
      [...line.matchAll(/secrets\.([A-Z0-9_]+)/g)]
        .map((m) => m[1])
        .filter((v) => SECRET_VAR.test(v) && !v.startsWith('GITHUB_') && !ctx.readsEnv.has(v))
        .map((v) => ({ file, line: i + 1, message: `secret ${v} is passed to the deployment but no example parameter file reads it` })),
    )
  })
}

const WIKI = 'docs/wiki'
const IMAGES = `${WIKI}/images`
const IMAGE_NAME = /^[A-Za-z0-9_-]+\.(svg|png)$/
const KEEP_MERMAID = '<!-- docs-check: keep-mermaid'
const DEPLOYED_NAME = /\b[a-z0-9][a-z0-9-]*-(?:dev|test|staging|prod|production|sandbox)-[a-z]{2,}[0-9]*\b/i
const SVG_REQUIRED = [
  { re: /<svg\b[^>]*\bviewBox="/, what: 'a viewBox on <svg>' },
  { re: /<svg\b[^>]*\bwidth="/, what: 'a width on <svg>' },
  { re: /<svg\b[^>]*\bheight="/, what: 'a height on <svg>' },
  { re: /<svg\b[^>]*\brole="img"/, what: 'role="img" on <svg>' },
  { re: /<title\b/, what: 'a <title>' },
  { re: /<desc\b/, what: 'a <desc>' },
  { re: /prefers-color-scheme:\s*dark/, what: 'a prefers-color-scheme: dark block' },
]
const SVG_FORBIDDEN = [
  { re: /<script\b/i, what: '<script>' },
  { re: /<foreignObject\b/i, what: '<foreignObject>' },
  { re: /@import\b/i, what: '@import' },
  { re: /\b(?:xlink:)?href\s*=\s*["'](?!#)/i, what: 'an external href' },
  { re: /url\(\s*(?!['"]?#)/i, what: 'an external url()' },
]

const lineOf = (text, index) => text.slice(0, index).split('\n').length

export function checkWikiDiagrams(root) {
  const problems = []
  const isInternal = internalOnly(root)
  const pages = walk(join(root, WIKI), (p) => p.endsWith('.md')).map((p) => relative(root, p).split(sep).join('/'))
  const referenced = new Set()
  for (const file of pages) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (/^\s*```+\s*mermaid\b/.test(line) && !(i > 0 && lines[i - 1].includes(KEEP_MERMAID))) {
        problems.push({ file, line: i + 1, message: `mermaid block in the wiki: draw it as an SVG under ${IMAGES}/ or mark it ${KEEP_MERMAID} -->` })
      }
      for (const m of line.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
        if (/^https?:/.test(m[1])) continue
        const target = relative(root, resolve(join(root, dirname(file)), m[1])).split(sep).join('/')
        if (!target.startsWith(`${IMAGES}/`)) problems.push({ file, line: i + 1, message: `image "${m[1]}" is outside ${IMAGES}/, which is all the wiki workflow publishes` })
        else if (!existsSync(join(root, target))) problems.push({ file, line: i + 1, message: `image "${m[1]}" does not exist` })
        else referenced.add(target)
      }
    })
  }
  const images = existsSync(join(root, IMAGES)) ? readdirSync(join(root, IMAGES)) : []
  for (const name of images) {
    const file = `${IMAGES}/${name}`
    if (!IMAGE_NAME.test(name) || !statSync(join(root, file)).isFile()) {
      problems.push({ file, line: 0, message: `only files named ${IMAGE_NAME} belong in ${IMAGES}; the wiki workflow copies nothing else` })
      continue
    }
    if (!referenced.has(file)) problems.push({ file, line: 0, message: 'no wiki page references this image' })
    if (!name.endsWith('.svg')) continue
    const svg = readFileSync(join(root, file), 'utf8')
    for (const { re, what } of SVG_REQUIRED) if (!re.test(svg)) problems.push({ file, line: 0, message: `SVG lacks ${what}` })
    for (const { re, what } of SVG_FORBIDDEN) {
      const m = svg.match(re)
      if (m) problems.push({ file, line: lineOf(svg, m.index), message: `SVG contains ${what}, which GitHub does not load through <img>` })
    }
    const named = isInternal(file) ? null : svg.match(DEPLOYED_NAME)
    if (named) problems.push({ file, line: lineOf(svg, named.index), message: `public diagram names a deployed resource ("${named[0]}"); use a template name such as ca-<name>` })
  }
  return problems
}

export function checkTree(root) {
  const ctx = buildContext(root)
  return [
    ...docFiles(root).flatMap((f) => checkDoc(root, f, ctx).map((p) => ({ file: f, ...p }))),
    ...checkWorkflows(root, ctx),
    ...checkWikiDiagrams(root),
  ]
}

function main() {
  const i = process.argv.indexOf('--root')
  const root = resolve(i > 0 ? process.argv[i + 1] : join(dirname(fileURLToPath(import.meta.url)), '..'))
  if (!statSync(root).isDirectory()) {
    console.error(`not a directory: ${root}`)
    process.exit(2)
  }
  const problems = checkTree(root)
  for (const p of problems) console.error(`✗ ${p.file}:${p.line}: ${p.message}`)
  if (problems.length) {
    console.error(`\n${problems.length} doc problem(s) in ${root}`)
    process.exit(1)
  }
  console.log(`✓ doc references and wiki diagrams check out (${docFiles(root).length} docs, ${root})`)
}

if (import.meta.url === `file://${process.argv[1]}`) main()
