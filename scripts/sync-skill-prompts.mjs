#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_DIR = 'docs/skills/tokenscope'
const GEN_TARGET = 'server/utils/skill-prompts.gen.ts'

const PS = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File'
const ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}'
const CLAUDE_SETUP_TOOLS = [
  'mcp__plugin_tokenscope_tokenscope__provision_emit',
  'mcp__plugin_tokenscope_tokenscope__my_usage',
  'mcp__tokenscope__provision_emit',
  'mcp__tokenscope__my_usage',
  `Bash(node "${ROOT_VAR}/scripts/device-id.mjs":*)`,
  `Bash(node "${ROOT_VAR}/scripts/claude-redeem.mjs":*)`,
  `Bash(${PS} "${ROOT_VAR}/scripts/device-id.ps1":*)`,
  `Bash(${PS} "${ROOT_VAR}/scripts/claude-redeem.ps1":*)`,
  `PowerShell(${PS} "${ROOT_VAR}/scripts/device-id.ps1")`,
  `PowerShell(${PS} "${ROOT_VAR}/scripts/claude-redeem.ps1":*)`,
]

// why(invariant): one row per source file; each target's own frontmatter lives here because the clients' frontmatter keys differ from the MCP skill's
export const MANIFEST = [
  {
    file: 'tokenscope-setup.md',
    konst: 'SKILL_SETUP',
    targets: [
      {
        kind: 'claude-code',
        path: 'plugin/commands/setup.md',
        frontmatter: [
          'description: Set up TokenScope on this device — connect + provision emitting (one OAuth consent; the durable credential is redeemed locally, never via chat)',
          `allowed-tools: ${CLAUDE_SETUP_TOOLS.join(', ')}`,
        ],
      },
      {
        kind: 'copilot-cli',
        path: 'copilot-plugin/skills/tokenscope-setup/SKILL.md',
        frontmatter: [
          'description: Connect GitHub Copilot CLI to TokenScope and provision emitting (one OAuth consent authenticates + provisions; the durable secret is redeemed locally, never via chat)',
        ],
      },
    ],
  },
  {
    file: 'tag.md',
    konst: 'SKILL_TAG',
    targets: [
      {
        kind: 'copilot-cli',
        path: 'copilot-plugin/skills/tag/SKILL.md',
        frontmatter: [
          "description: 'Tag your untagged sessions to TokenScope projects: accept the suggested projects in one go, or tag one session to a budget and/or activity'",
          "argument-hint: '[session id]'",
        ],
      },
    ],
  },
  {
    file: 'project.md',
    konst: 'SKILL_PROJECT',
    targets: [
      {
        kind: 'copilot-cli',
        path: 'copilot-plugin/skills/project/SKILL.md',
        frontmatter: [
          'description: Bind this repository to a TokenScope project budget by writing a .tokenscope file at the repo root',
          "argument-hint: '[project code or search text]'",
        ],
      },
    ],
  },
  {
    file: 'usage.md',
    konst: 'SKILL_USAGE',
    targets: [
      {
        kind: 'copilot-cli',
        path: 'copilot-plugin/skills/usage/SKILL.md',
        frontmatter: [
          'description: Show your month-to-date Copilot CLI token spend split by project budget, unallocated, and activity',
        ],
      },
    ],
  },
]

// why(invariant): 'skill' is the MCP skill file (served only to clients that negotiate skills); it keeps every 'mcp' block and adds its own, so prompts stay as they were
const KINDS = ['mcp', 'skill', 'claude-code', 'copilot-cli']
const NAME_PATTERN = /^[\da-z]+(?:-[\da-z]+)*$/

// why(invariant): a Windows checkout may turn the sources into CRLF; every line ending is read as LF so the generated output is the same bytes on every platform
export const toLf = (text) => text.replace(/\r\n?/g, '\n')

export function splitFrontmatter(rawText, file) {
  const text = toLf(rawText)
  const m = /^---\n([\s\S]*?)\n---\n\n?/.exec(text)
  if (!m) throw new Error(`${file}: no YAML frontmatter`)
  const fields = {}
  for (const line of m[1].split('\n')) {
    const f = /^(name|description): (?:'((?:[^']|'')*)'|(\S.*))$/.exec(line)
    if (!f) throw new Error(`${file}: frontmatter line not understood: ${line}`)
    fields[f[1]] = f[2] !== undefined ? f[2].replaceAll("''", "'") : f[3]
  }
  const { name, description } = fields
  if (!name || name.length > 64 || !NAME_PATTERN.test(name)) throw new Error(`${file}: frontmatter name "${name}" is not a valid skill name`)
  if (!description || description.length > 1024) throw new Error(`${file}: frontmatter description must be 1-1024 characters`)
  return { raw: m[1], name, description, body: text.slice(m[0].length) }
}

// why(invariant): <!-- client:a,b --> ... <!-- /client --> keeps the block only for the named targets; markers never reach an output
export function renderFor(body, kind, file) {
  const out = []
  let keep = true
  let open = false
  for (const line of body.split('\n')) {
    const start = /^<!-- client:([a-z,-]+) -->$/.exec(line)
    if (start) {
      if (open) throw new Error(`${file}: client blocks do not nest`)
      const kinds = start[1].split(',')
      if (kinds.some((k) => !KINDS.includes(k))) throw new Error(`${file}: unknown client in ${line}`)
      open = true
      keep = kinds.includes(kind) || (kind === 'skill' && kinds.includes('mcp'))
      continue
    }
    if (line === '<!-- /client -->') {
      if (!open) throw new Error(`${file}: stray closing client marker`)
      open = false
      keep = true
      continue
    }
    if (keep) out.push(line)
  }
  if (open) throw new Error(`${file}: unclosed client block`)
  const text = out.join('\n').replace(/\s*$/, '\n')
  return kind === 'claude-code' ? text.replaceAll('<plugin>', ROOT_VAR) : text
}

export function generateAll(root = defaultRoot) {
  const files = {}
  let gen =
    '// AUTO-GENERATED — DO NOT EDIT BY HAND.\n' +
    '// Source of truth: docs/skills/tokenscope/*.md\n' +
    '// Regenerate: npm run sync:skill-prompts   ·   Verified in CI: npm run check:skill-prompts-sync\n\n'
  for (const { file, konst, targets } of MANIFEST) {
    const src = toLf(readFileSync(resolve(root, SOURCE_DIR, file), 'utf8'))
    const { raw, name, description, body } = splitFrontmatter(src, file)
    const prompt = renderFor(body, 'mcp', file)
    gen += `export const ${konst} = ${JSON.stringify(prompt)}\n`
    gen += `export const ${konst}_MD = ${JSON.stringify(`---\n${raw}\n---\n\n${renderFor(body, 'skill', file)}`)}\n`
    gen += `export const ${konst}_NAME = ${JSON.stringify(name)}\n`
    gen += `export const ${konst}_DESCRIPTION = ${JSON.stringify(description)}\n`
    for (const t of targets) {
      const marker = `<!-- generated from ${SOURCE_DIR}/${file}: edit that file, then run npm run sync:skill-prompts -->`
      files[t.path] = `---\n${t.frontmatter.join('\n')}\n---\n${marker}\n\n${renderFor(body, t.kind, file)}`
    }
  }
  files[GEN_TARGET] = gen
  return files
}

export function generate(root = defaultRoot) {
  return generateAll(root)[GEN_TARGET]
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = generateAll()
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(resolve(defaultRoot, path)), { recursive: true })
    writeFileSync(resolve(defaultRoot, path), content, 'utf8')
    console.log(`  ✓  ${path}`)
  }
  console.log('\nDone. Verify with: npm run check:skill-prompts-sync')
}
