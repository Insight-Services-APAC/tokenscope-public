import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const COMMANDS_DIR = join(process.cwd(), 'plugin/commands')

function parseFrontmatter(content: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/.exec(content)
  if (!m) return {}
  const out: Record<string, string> = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line)
    if (kv) out[kv[1]] = kv[2].trim()
  }
  return out
}

function fencedBashBlocks(content: string): string[] {
  return [...content.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1])
}

const commandFiles = readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.md'))

describe('command-frontmatter — allowed-tools is never the blanket Bash(node:*) grant', () => {
  it.each(commandFiles)('%s does not grant bare Bash(node:*)', (file) => {
    const content = readFileSync(join(COMMANDS_DIR, file), 'utf8')
    const fm = parseFrontmatter(content)
    expect(fm['allowed-tools'], `${file} has no allowed-tools frontmatter`).toBeDefined()
    const entries = (fm['allowed-tools'] ?? '').split(',').map((s) => s.trim())
    expect(entries, `${file}'s allowed-tools grants bare Bash(node:*)`).not.toContain('Bash(node:*)')
  })

  it('every command narrows to a SPECIFIC script path, not just "not the blanket grant"', () => {
    for (const file of commandFiles) {
      const content = readFileSync(join(COMMANDS_DIR, file), 'utf8')
      const fm = parseFrontmatter(content)
      const entries = (fm['allowed-tools'] ?? '').split(',').map((s) => s.trim())
      for (const entry of entries.filter((e) => e.startsWith('Bash('))) {
        expect(entry, `${file}'s Bash grant "${entry}" does not name a specific script`).toMatch(
          /^Bash\((?:node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/[\w.-]+\.mjs"|C:\/Windows\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/[\w.-]+\.ps1"):\*\)$/,
        )
      }
      for (const entry of entries.filter((e) => e.startsWith('PowerShell('))) {
        expect(entry, `${file}'s PowerShell grant "${entry}" does not name a specific script`).toMatch(
          /^PowerShell\(C:\/Windows\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/[\w.-]+\.ps1"(?::\*)?\)$/,
        )
      }
    }
  })
})

describe('command-frontmatter — $ARGUMENTS is never interpolated unsafely for its target script', () => {
  const ALLOWS_BARE_ARGUMENTS = new Set(['backfill.md'])

  it.each(commandFiles)('%s: $ARGUMENTS in a fenced bash block is either double-quoted, or the documented bare exception', (file) => {
    const content = readFileSync(join(COMMANDS_DIR, file), 'utf8')
    for (const block of fencedBashBlocks(content)) {
      if (!block.includes('$ARGUMENTS')) continue
      const bareUsage = /(?<!")\$ARGUMENTS(?!")/.test(block) && !block.includes('"$ARGUMENTS"')
      if (bareUsage) {
        expect(ALLOWS_BARE_ARGUMENTS.has(file), `${file} interpolates $ARGUMENTS unquoted but is not the documented backfill.md exception`).toBe(true)
      }
    }
  })

  it('backfill.md really is bare (multi-flag) — a regression pin so "fixing" it to quoted silently breaks multi-flag use', () => {
    const content = readFileSync(join(COMMANDS_DIR, 'backfill.md'), 'utf8')
    const [block] = fencedBashBlocks(content)
    expect(block).toContain(' $ARGUMENTS')
    expect(block).not.toContain('"$ARGUMENTS"')
  })

  it('statusline.md is double-quoted (a single on/off value, never split/globbed)', () => {
    const content = readFileSync(join(COMMANDS_DIR, 'statusline.md'), 'utf8')
    const [block] = fencedBashBlocks(content)
    expect(block).toContain('"$ARGUMENTS"')
  })
})

describe('command-frontmatter — setup.md step 4 is a FIXED command, not the old "authoritative tool response" prose', () => {
  it('the documented redeem invocation passes only --handoff-code — never --redeem-url or --api-base', () => {
    const content = readFileSync(join(COMMANDS_DIR, 'setup.md'), 'utf8')
    const blocks = fencedBashBlocks(content).filter((b) => b.includes('claude-redeem.mjs'))
    expect(blocks, 'setup.md documents no claude-redeem.mjs invocation').toHaveLength(1)
    expect(blocks[0]).toContain('--handoff-code')
    for (const block of fencedBashBlocks(content)) {
      expect(block).not.toContain('--redeem-url')
      expect(block).not.toContain('--api-base')
    }
  })

  it('no longer defers to "the tool response is the authoritative command"', () => {
    const content = readFileSync(join(COMMANDS_DIR, 'setup.md'), 'utf8')
    expect(content).not.toMatch(/authoritative command/i)
  })

  it('the PowerShell lane redeem (#408) is the same fixed --handoff-code invocation, and is granted', () => {
    const content = readFileSync(join(COMMANDS_DIR, 'setup.md'), 'utf8')
    const blocks = fencedBashBlocks(content).filter((b) => b.includes('claude-redeem.ps1'))
    expect(blocks).toHaveLength(1)
    expect(blocks[0].trim()).toBe(
      'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${CLAUDE_PLUGIN_ROOT}/scripts/claude-redeem.ps1" --handoff-code <code>',
    )
    expect(parseFrontmatter(content)['allowed-tools']).toContain(
      'Bash(C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${CLAUDE_PLUGIN_ROOT}/scripts/claude-redeem.ps1":*)',
    )
  })

  it('every PowerShell-lane script is granted to the PowerShell tool too, in the Bash grant\'s shape', () => {
    for (const file of readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.md'))) {
      const fileTools = String(parseFrontmatter(readFileSync(join(COMMANDS_DIR, file), 'utf8'))['allowed-tools'] ?? '')
      for (const [, cmd] of fileTools.matchAll(/Bash\(((?:[A-Za-z]:\/[^ ]*\/)?powershell\.exe [^)]*)\)/g)) {
        const bare = cmd.replace(/:\*$/, '')
        const grants = [`PowerShell(${cmd})`, `PowerShell(${bare})`]
        expect(grants.some((g) => fileTools.includes(g)), `${file}: no PowerShell grant for ${bare}`).toBe(true)
      }
    }
    const tools = String(parseFrontmatter(readFileSync(join(COMMANDS_DIR, 'setup.md'), 'utf8'))['allowed-tools'])
    expect(tools).toContain(
      'PowerShell(C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${CLAUDE_PLUGIN_ROOT}/scripts/claude-redeem.ps1":*)',
    )
  })
})

describe('command-frontmatter — setup.md step 0 picks the lane BEFORE the consent (#408 S6)', () => {
  const content = readFileSync(join(COMMANDS_DIR, 'setup.md'), 'utf8')
  const at = (s: string) => {
    const i = content.indexOf(s)
    expect(i, `setup.md does not contain ${JSON.stringify(s)}`).toBeGreaterThan(-1)
    return i
  }

  it('the runtime check comes before step 1 (my_usage, which can start the OAuth consent)', () => {
    expect(at('### 0. Detect the platform and runtime')).toBeLessThan(at('### 1. Ensure the MCP connection'))
    expect(at('scripts/device-id.mjs" --tool claude-code')).toBeLessThan(at('### 1. Ensure the MCP connection'))
  })

  it('POSIX without Node stops before provision_emit and names the install line per OS', () => {
    const step0 = content.slice(at('### 0.'), at('### 1.'))
    expect(step0).toMatch(/STOP here/)
    expect(step0).toMatch(/Do not call\s+`my_usage` or `provision_emit`/)
    expect(step0).toContain('sudo apt-get install -y nodejs')
    expect(step0).toContain('brew install node')
    expect(step0).toMatch(/container/)
  })

  it('Windows without Node takes the PowerShell lane and explains emit-only before step 1', () => {
    const step0 = content.slice(at('### 0.'), at('### 1.'))
    expect(step0).toContain('scripts/device-id.ps1"')
    expect(step0).toContain('emit-only')
    expect(step0).toContain('winget install OpenJS.NodeJS.LTS')
  })
})

describe('command-frontmatter — Windows PowerShell is never resolved through PATH', () => {
  const ABSOLUTE = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
  const SKILLS_DIR = join(process.cwd(), 'docs/skills/tokenscope')
  const HAS_SKILLS = !PUBLIC_SNAPSHOT
  const docs = [
    ...commandFiles.map((f) => join(COMMANDS_DIR, f)),
    ...(HAS_SKILLS ? readdirSync(SKILLS_DIR).filter((f) => f.endsWith('.md')).map((f) => join(SKILLS_DIR, f)) : []),
  ]
  const invocation = /\b(?:powershell|pwsh)(?:\.exe)?\s+-/gi

  it.each(docs)('%s starts every PowerShell invocation with the absolute system path', (file) => {
    const content = readFileSync(file, 'utf8')
    for (const m of content.matchAll(invocation)) {
      const start = m.index
      const prefix = content.slice(Math.max(0, start - (ABSOLUTE.length - 'powershell.exe'.length)), start)
      expect(`${prefix}${m[0]}`, `${file} runs PowerShell by bare name: ${JSON.stringify(m[0])}`).toMatch(
        /^C:\/Windows\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe\s+-$/,
      )
    }
  })

  it.each(commandFiles)('%s grants PowerShell only by its absolute path', (file) => {
    const entries = String(parseFrontmatter(readFileSync(join(COMMANDS_DIR, file), 'utf8'))['allowed-tools'] ?? '')
      .split(',')
      .map((s) => s.trim())
    for (const entry of entries) {
      const inner = /^(?:Bash|PowerShell)\((.*)\)$/.exec(entry)?.[1] ?? ''
      if (!/powershell|pwsh/i.test(inner)) continue
      expect(inner.startsWith(`${ABSOLUTE} `), `${file}: grant "${entry}" does not start with ${ABSOLUTE}`).toBe(true)
    }
  })

  it('names the fallback for a Windows not installed on C:', () => {
    const files = [join(COMMANDS_DIR, 'setup.md'), join(COMMANDS_DIR, 'status.md')]
    if (HAS_SKILLS) files.push(join(SKILLS_DIR, 'tokenscope-setup.md'))
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), file).toContain('$env:SystemRoot')
    }
  })
})
