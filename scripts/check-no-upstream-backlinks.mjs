#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})'
const REPO = '[A-Za-z0-9._-]{1,100}'
const SHORT_REF = new RegExp(`(?<![\\w/.@-])(${OWNER})/(${REPO})(?:#\\d+|@[0-9a-f]{7,40})\\b`, 'g')
const URL_REF = new RegExp(
  `(?<![\\w.-])github\\.com/(${OWNER})/(${REPO})/(?:issues|pull|discussions|commit)/[0-9A-Za-z]+`,
  'gi',
)

export function ownOwner(env = process.env, git = runGit) {
  const fromEnv = env.GITHUB_ACTIONS === 'true' ? (env.GITHUB_REPOSITORY ?? '').split('/')[0] : ''
  if (fromEnv) return fromEnv
  try {
    const url = git(['remote', 'get-url', 'origin']).trim()
    return url.match(/github\.com[:/]([^/]+)\//)?.[1] ?? null
  } catch {
    return null
  }
}

export function findUpstreamRefs(text, owner) {
  const own = (owner ?? '').toLowerCase()
  const out = new Set()
  for (const re of [SHORT_REF, URL_REF]) {
    for (const m of String(text ?? '').matchAll(re)) {
      if (m[1].toLowerCase() !== own) out.add(m[0])
    }
  }
  return [...out]
}

function runGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

const ANCHOR_REST = String.raw`"[^>\n]*>(?:[^<\n]|<(?!\/?a\b))*<\/a>`
const DEPENDABOT_SAFE_ANCHORS = [
  new RegExp(String.raw`<a href="https:\/\/redirect\.github\.com\/[^"\n]*` + ANCHOR_REST, 'g'),
  new RegExp(String.raw`<a href="https:\/\/github\.com\/[^/"\s]+\/[^/"\s]+\/commit\/[0-9a-f]{7,40}` + ANCHOR_REST, 'g'),
]

export function prTexts(pr) {
  if (!pr) return []
  let body = pr.body ?? ''
  if (pr.user?.login === 'dependabot[bot]' && pr.user?.type === 'Bot') {
    for (const re of DEPENDABOT_SAFE_ANCHORS) body = body.replace(re, '')
  }
  return [
    { where: 'PR title', text: pr.title ?? '' },
    { where: 'PR body', text: body },
  ]
}

export function currentBranch(git = runGit) {
  try {
    return git(['branch', '--show-current']).trim() || null
  } catch {
    return null
  }
}

function commitMessages(range, git = runGit) {
  return git(['log', '--format=%H%x00%B%x1e', range])
    .split('\x1e')
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const [sha, body] = c.split('\0')
      return { where: `commit ${sha.slice(0, 8)}`, text: body }
    })
}

const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace', '--exec-path'])
const GH_GLOBAL_WITH_VALUE = new Set(['-R', '--repo', '--hostname'])

export function lex(command) {
  const s = String(command)
  const segs = []
  const fresh = (afterPipe) => ({ words: [], dynamic: [], raw: '', expands: false, grouped: false, stdin: false, writes: false, heredocUnread: false, afterPipe })
  let cur = fresh(false)
  let word = null
  let dyn = false
  const heredocs = []
  const endWord = () => {
    if (word !== null) {
      cur.words.push(word)
      cur.dynamic.push(dyn)
    }
    word = null
    dyn = false
  }
  const endSeg = (afterPipe) => {
    endWord()
    if (cur.words.length || cur.hasHeredoc) segs.push(cur)
    cur = fresh(afterPipe)
  }
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === "'") {
      const j = s.indexOf("'", i + 1)
      const end = j < 0 ? s.length : j
      word = (word ?? '') + s.slice(i + 1, end)
      cur.raw += s.slice(i, end + 1)
      i = end
    } else if (ch === '"') {
      let j = i + 1
      let buf = ''
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && j + 1 < s.length && '"\\$`'.includes(s[j + 1])) buf += s[++j]
        else {
          if (s[j] === '$' || s[j] === '`') cur.expands = dyn = true
          buf += s[j]
        }
      }
      word = (word ?? '') + buf
      cur.raw += s.slice(i, j + 1)
      i = j
    } else if (ch === '\\') {
      if (s[i + 1] !== '\n') word = (word ?? '') + (s[i + 1] ?? '')
      cur.raw += s.slice(i, i + 2)
      i++
    } else if (ch === '\n' && heredocs.length) {
      endSeg(false)
      i = readHeredocs(s, i + 1, heredocs.splice(0)) - 1
    } else if (ch === '\n' || ch === ';') {
      endSeg(false)
    } else if (ch === '&' && s[i + 1] === '&') {
      i++
      endSeg(false)
    } else if (ch === '&' && s[i + 1] === '>') {
      i++
      endWord()
      cur.writes = true
      let k = i + 1
      while (k < s.length && s[k] === '>') k++
      while (k < s.length && (s[k] === ' ' || s[k] === '\t')) k++
      while (k < s.length && !/[\s;&|()<>]/.test(s[k])) k++
      cur.raw += s.slice(i - 1, k)
      i = k - 1
    } else if (ch === '>' || ch === '<') {
      if (ch === '<') cur.stdin = true
      if (word !== null && /^\d+$/.test(word)) word = null
      endWord()
      const heredoc = ch === '<' && s[i + 1] === '<' && s[i + 2] !== '<'
      let j = i + 1
      while (j < s.length && '<>&'.includes(s[j])) j++
      const strip = heredoc && s[j] === '-'
      if (strip) j++
      while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++
      let k = j
      if (heredoc) {
        const d = heredocDelimiter(s, j)
        k = d.end
        heredocs.push({ seg: cur, delim: d.delim, quoted: d.quoted, unread: d.unread, strip })
        cur.hasHeredoc = true
      } else {
        while (k < s.length && !/[\s;&|()<>]/.test(s[k])) k++
        const target = s.slice(j, k)
        const dup = s.slice(i, j).includes('&') && /^(?:\d+|-)$/.test(target)
        if (ch === '>' && !dup && target !== '/dev/null') cur.writes = true
      }
      cur.raw += s.slice(i, k)
      i = k - 1
    } else if (ch === '&') {
      cur.grouped = true
      endSeg(false)
    } else if (ch === '|') {
      if (s[i + 1] === '|') {
        i++
        endSeg(false)
      } else endSeg(true)
    } else if ('(){}'.includes(ch)) {
      cur.grouped = true
      endWord()
      cur.raw += ch
    } else if (/\s/.test(ch)) {
      endWord()
      cur.raw += ch
    } else {
      if (ch === '$' || ch === '`') cur.expands = dyn = true
      if ('*?['.includes(ch)) dyn = true
      word = (word ?? '') + ch
      cur.raw += ch
    }
  }
  endSeg(false)
  return segs
}

function heredocDelimiter(s, j) {
  let delim = ''
  let quoted = false
  let unread = false
  let k = j
  while (k < s.length && !/[\s;&|()<>]/.test(s[k])) {
    const c = s[k]
    if (c === '$' && (s[k + 1] === "'" || s[k + 1] === '"')) unread = true
    if (c === "'" || c === '"') {
      quoted = true
      const close = s.indexOf(c, k + 1)
      if (close < 0) return { delim, quoted, unread: true, end: s.length }
      if (c === '"' && s.slice(k + 1, close).includes('\\')) unread = true
      delim += s.slice(k + 1, close)
      k = close + 1
    } else if (c === '\\') {
      quoted = true
      delim += s[k + 1] ?? ''
      k += 2
    } else {
      delim += c
      k++
    }
  }
  return { delim, quoted, unread: unread || delim === '', end: k }
}

function readHeredocs(s, pos, pending) {
  for (const h of pending) {
    let body = ''
    let closed = false
    while (pos < s.length) {
      const nl = s.indexOf('\n', pos)
      const end = nl < 0 ? s.length : nl
      const line = s.slice(pos, end)
      pos = end + 1
      if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) {
        closed = true
        break
      }
      if (!h.quoted && line.endsWith('\\')) h.unread = true
      body += line + '\n'
    }
    h.seg.raw += '\n' + body
    if (h.unread || !closed) h.seg.heredocUnread = true
    if (!h.quoted && /[$`]/.test(body)) h.seg.expands = true
  }
  return pos
}

export function simpleCommands(command) {
  return lex(command).map((g) => g.words)
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

export function gitOrGh(words) {
  let i = 0
  while (i < words.length && ASSIGNMENT.test(words[i])) i++
  const env = words.slice(0, i)
  const exe = words[i]
  if (exe !== 'git' && exe !== 'gh') return null
  const withValue = exe === 'git' ? GIT_GLOBAL_WITH_VALUE : GH_GLOBAL_WITH_VALUE
  const g0 = ++i
  while (i < words.length && words[i].startsWith('-')) i += withValue.has(words[i]) ? 2 : 1
  return { tool: exe, sub: words[i], subAt: i, args: words.slice(i + 1), globals: words.slice(g0, i), env }
}

const GIT_PUBLISH = ['commit', 'push', 'tag']
const GH_PUBLISH = ['pr', 'issue', 'release', 'api', 'gist']

export function classify(words) {
  const c = gitOrGh(words)
  return c && (c.tool === 'git' ? GIT_PUBLISH : GH_PUBLISH).includes(c.sub) ? c : null
}

const MENTION = /\bgit\b[\s\S]*?\b(?:commit|push|tag)\b|\bgh\b[\s\S]*?\b(?:pr|issue|release|api|gist)\b/
export const mentionsPublish = (text) => MENTION.test(String(text))

const STATE_CHANGERS = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'alias', 'source', '.', 'set', 'declare', 'typeset', 'local', 'readonly', 'shopt', 'eval', 'exec', 'builtin', 'command', 'trap', 'hash', 'enable', 'read', 'mapfile', 'readarray'])
const TEXT_ONLY = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail', 'wc', 'tee', 'true', 'false'])

function headOf(words) {
  let i = 0
  while (i < words.length && ASSIGNMENT.test(words[i])) i++
  return i
}

const setsVariable = (words, h) => words[h] === 'printf' && /^-v/.test(words[h + 1] ?? '')

function plainText(g) {
  const h = headOf(g.words)
  const exe = g.words[h]
  if (!TEXT_ONLY.has(exe) || g.dynamic[h] || g.expands || g.grouped || g.heredocUnread) return false
  if (setsVariable(g.words, h)) return false
  if (exe === 'rg' && g.words.some((w) => /^--pre(?:=|$)/.test(w))) return false
  return true
}

function inertMention(segs, idx) {
  if (!plainText(segs[idx])) return false
  let writes = segs[idx].writes || segs[idx].words[headOf(segs[idx].words)] === 'tee'
  let k = idx + 1
  for (; k < segs.length && segs[k].afterPipe; k++) {
    if (!plainText(segs[k])) return false
    if (segs[k].writes || segs[k].words[headOf(segs[k].words)] === 'tee') writes = true
  }
  if (!writes) return true
  for (; k < segs.length; k++) if (!plainText(segs[k])) return false
  return true
}

export function mayRunGit(command) {
  if (/\bgit\b/.test(String(command))) return true
  return lex(command).some((seg) => seg.dynamic[headOf(seg.words)] || seg.words[headOf(seg.words)] === 'git')
}
const GH_COMMANDS = new Set(['alias', 'api', 'attestation', 'auth', 'browse', 'cache', 'codespace', 'completion', 'config', 'copilot', 'extension', 'gist', 'gpg-key', 'help', 'issue', 'label', 'org', 'pr', 'project', 'release', 'repo', 'ruleset', 'run', 'search', 'secret', 'ssh-key', 'status', 'variable', 'workflow', 'version'])

const PUSH_PLAIN_FLAGS = /^(?:-u|--set-upstream|-q|--quiet|-v|--verbose|--progress|--porcelain|--no-verify|-f|--force|--force-with-lease(?:=[^\s]*)?|--force-if-includes)$/

export function pushConfigRedirects(git = runGit) {
  try {
    if (/^matching$/i.test(git(['config', '--get', 'push.default']).trim())) return true
  } catch {
    /* unset */
  }
  try {
    return git(['config', '--get-regexp', '^remote\\..*\\.push$']).trim() !== ''
  } catch {
    return false
  }
}

export function gitAlias(name, git = runGit) {
  try {
    return git(['config', '--get', `alias.${name}`]).trim() || null
  } catch {
    return null
  }
}

function pushRefusal(c, branch, pushRedirected) {
  const positional = []
  for (const a of c.args) {
    if (a.startsWith('-')) {
      if (!PUSH_PLAIN_FLAGS.test(a)) return `\`git push ${a}\` is not a plain push of the current branch; push the branch alone`
    } else positional.push(a)
  }
  if (positional.length > 2) return 'it pushes several refs; push the current branch alone'
  if (positional[0] && positional[0] !== 'origin') return 'it pushes to a remote other than origin'
  if (positional[1] && positional[1] !== 'HEAD' && positional[1] !== branch) {
    return 'it pushes a ref other than the current branch; check out that branch and push it'
  }
  if (!positional[1] && pushRedirected) {
    return 'git config (push.default=matching or remote.*.push) would push other refs; name the branch: git push origin HEAD'
  }
  return null
}

export function unmodelledForm(command, branch = null, pushRedirected = false, aliasOf = gitAlias) {
  let changed = false
  const segs = lex(command)
  for (const [idx, seg] of segs.entries()) {
    const words = seg.words
    const i = headOf(words)
    const head = words[i]
    if (seg.dynamic[i]) return 'its command name is built at run time ($…, backticks or a glob); run git or gh by name'
    if (setsVariable(words, i)) changed = true
    if (seg.heredocUnread && mentionsPublish(seg.raw)) {
      return 'it has a heredoc whose delimiter the gate cannot read or find, so it cannot tell where the commands resume; use a plain quoted delimiter such as EOF'
    }
    if (head === undefined || STATE_CHANGERS.has(head)) {
      changed = true
      if (mentionsPublish(seg.raw)) return `it runs git or gh through \`${head ?? words[0]}\`; run the git or gh command directly`
      continue
    }
    const c = gitOrGh(words)
    if (!c) {
      if (mentionsPublish(seg.raw) && !inertMention(segs, idx)) return `it runs git or gh through \`${head}\`; run the git or gh command directly`
      continue
    }
    if (seg.dynamic[c.subAt]) return `its ${c.tool} subcommand is built at run time ($…, backticks or a glob); name the subcommand literally`
    const pub = (c.tool === 'git' ? GIT_PUBLISH : GH_PUBLISH).includes(c.sub)
    if (!pub) {
      if (c.tool === 'gh' && c.sub && !GH_COMMANDS.has(c.sub)) return `\`gh ${c.sub}\` is an alias or extension the gate cannot see through; run the gh command it stands for`
      if (c.tool === 'git' && c.sub && aliasOf(c.sub)) return `\`git ${c.sub}\` is a git alias the gate cannot see through; run the git command it stands for`
      if (c.tool === 'git' && c.globals.length && mentionsPublish(seg.raw)) return 'it passes git options that can define commands; run the git command directly'
      continue
    }
    if (changed) return 'something before it changes the directory or environment; run it on its own from the checkout'
    if (seg.expands) return 'it uses shell expansion ($VAR, $(...) or backticks) the gate cannot see through; write the text to a file and pass the literal path'
    if (seg.grouped) return 'it runs inside a group, subshell or background job; run it on its own'
    if (seg.stdin || seg.afterPipe) return 'it reads its input from the shell (<, << or a pipe); pass a literal file path instead'
    const envOk = c.tool === 'git' && c.sub === 'push' && c.env.every((e) => e === 'SKIP_EXTERNAL_REVIEW=1')
    if (c.env.length && !envOk) return 'it sets environment variables on the command; run it without them'
    if (c.tool === 'git' && c.globals.length) return `it passes git options before \`${c.sub}\` (${c.globals.join(' ')}); run it without them from the checkout`
    if (c.tool === 'git' && c.sub === 'push') {
      const r = pushRefusal(c, branch, pushRedirected)
      if (r) return r
    }
  }
  return null
}

function bodyFiles(args, cmd = {}) {
  const out = []
  if (cmd.tool === 'gh' && cmd.sub === 'gist' && args[0] === 'create') {
    for (let i = 1; i < args.length; i++) {
      if (['-d', '--desc', '-f', '--filename'].includes(args[i])) i++
      else if (!args[i].startsWith('-')) out.push(args[i])
    }
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    let m
    if ((m = a.match(/^--(?:body-file|file|input|notes-file)=(.*)$/))) out.push(m[1])
    else if (['--body-file', '--file', '--input', '--notes-file', '-F'].includes(a)) out.push(args[++i] ?? '')
    else if ((m = a.match(/^-F(.+)$/))) out.push(m[1])
  }
  return out
    .map((v) => (v.includes('=@') ? v.slice(v.indexOf('=@') + 2) : v.includes('=') ? null : v))
    .filter((v) => v !== null)
}

export function hookTexts(command, { read = (p) => readFileSync(p, 'utf8'), git = runGit } = {}) {
  const cmds = simpleCommands(command).map(classify).filter(Boolean)
  const unmodelled = unmodelledForm(command, currentBranch(git), pushConfigRedirects(git), (n) => gitAlias(n, git))
  if (!cmds.length && !unmodelled) return []
  const texts = [{ where: 'command', text: command }]
  if (unmodelled) texts.push({ where: 'command', unreadable: unmodelled, text: '' })
  let scanCommits = false
  for (const c of cmds) {
    for (const path of bodyFiles(c.args, c)) {
      if (!path || path === '-' || path.includes('$')) {
        texts.push({ where: `${c.tool} ${c.sub}: body from ${path || 'stdin'}`, unreadable: true, text: '' })
        continue
      }
      try {
        texts.push({ where: path, text: read(path) })
      } catch {
        texts.push({ where: path, unreadable: true, text: '' })
      }
    }
    if (c.tool === 'git' && c.sub === 'push') scanCommits = true
    if (c.tool === 'gh' && c.sub === 'pr' && c.args[0] === 'create' && c.args.some((a) => /^--fill/.test(a))) scanCommits = true
  }
  if (scanCommits) {
    try {
      texts.push(...commitMessages('@{upstream}..HEAD', git))
    } catch {
      try {
        texts.push(...commitMessages('origin/main..HEAD', git))
      } catch {
        /* no upstream to compare against */
      }
    }
  }
  return texts
}

function report(findings) {
  return findings.map((f) => `  ${f.where}: ${f.refs.join(', ')}`).join('\n')
}

const ADVICE =
  'GitHub would post a "mentioned this" backlink naming our repository on that issue, and editing later does not remove it. ' +
  'Write upstream issues as plain text, e.g. "Claude Code issue 67657": no owner/repo, no URL, no leading #.'

function check(texts, owner) {
  return texts
    .map((t) => ({
      where: t.where,
      refs: t.unreadable
        ? [typeof t.unreadable === 'string' ? `(cannot check: ${t.unreadable})` : '(cannot read this body: use a literal file path the gate can open)']
        : findUpstreamRefs(t.text, owner),
    }))
    .filter((f) => f.refs.length)
}

function main(argv) {
  const owner = ownOwner()
  if (argv.includes('--hook')) {
    let input
    try {
      input = JSON.parse(readFileSync(0, 'utf8'))
    } catch {
      return 0
    }
    const findings = check(hookTexts(String(input?.tool_input?.command ?? '')), owner)
    if (findings.length) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `Upstream-backlink gate: this would publish references to another repository:\n${report(findings)}\n${ADVICE}`,
          },
        }),
      )
    }
    return 0
  }

  const texts = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--text-file') texts.push({ where: argv[++i], text: readFileSync(argv[i], 'utf8') })
    else if (a === '--stdin') texts.push({ where: 'stdin', text: readFileSync(0, 'utf8') })
    else if (a === '--commits') texts.push(...commitMessages(argv[++i]))
    else if (a === '--github-event') {
      texts.push(...prTexts(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request))
    } else {
      console.error(`unknown argument: ${a}`)
      return 2
    }
  }
  if (!argv.length) {
    console.error('usage: --text-file <path> | --stdin | --commits <range> | --github-event | --hook (nothing was checked)')
    return 2
  }
  const findings = check(texts, owner)
  if (!findings.length) return 0
  console.error(`References to another repository (own owner: ${owner ?? 'unknown'}):\n${report(findings)}\n${ADVICE}`)
  return 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2))
}
