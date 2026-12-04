// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'
import { SKILL_SETUP } from '../../../server/utils/skill-prompts.gen'

const root = process.cwd()
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const CREDENTIAL_STORES = ['~/.claude/settings.json', '~/.tokenscope/config.json']

function provisionEmitDeclaration(): string {
  const src = read('server/utils/mcp.ts')
  const start = src.indexOf("'provision_emit',")
  expect(start, "mcp.ts no longer registers a tool named 'provision_emit'").toBeGreaterThan(-1)
  const end = src.indexOf('async (args, ctx) =>', start)
  expect(end, 'provision_emit declaration has no handler — scoping anchor moved').toBeGreaterThan(start)
  return src.slice(start, end)
}

const SKILL_SOURCE_MD = 'docs/skills/tokenscope/tokenscope-setup.md'
const HAS_SKILL_SOURCE = !PUBLIC_SNAPSHOT

const SURFACES: Array<{ label: string; text: () => string }> = [
  { label: 'plugin/commands/setup.md (Claude client copy)', text: () => read('plugin/commands/setup.md') },
  ...(HAS_SKILL_SOURCE
    ? [
        {
          label: `${SKILL_SOURCE_MD} (server skill source)`,
          text: () => read(SKILL_SOURCE_MD),
        },
      ]
    : []),
  { label: 'SKILL_SETUP (generated, served over MCP)', text: () => SKILL_SETUP },
  { label: 'mcp.ts provision_emit descriptions', text: provisionEmitDeclaration },
  {
    label: 'copilot-plugin/skills/tokenscope-setup/SKILL.md (Copilot lane)',
    text: () => read('copilot-plugin/skills/tokenscope-setup/SKILL.md'),
  },
]

describe('setup prompts never name a file that holds the durable emit credential', () => {
  for (const { label, text } of SURFACES) {
    for (const store of CREDENTIAL_STORES) {
      it(`${label} does not name ${store}`, () => {
        expect(
          text(),
          `${label} names ${store}. That file holds TOKENSCOPE_OAUTH_REFRESH_TOKEN as a sibling of the instance id, so pointing the model at it leaks a durable credential into the transcript on the NORMAL setup flow. Use the device-id helper instead.`,
        ).not.toContain(store)
      })
    }
  }
})

describe('setup prompts point at the credential-free device-id helper instead', () => {
  it('the Claude client copy runs device-id.mjs and grants exactly that command', () => {
    const content = read('plugin/commands/setup.md')
    expect(content).toContain('scripts/device-id.mjs')
    expect(content).toContain('Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/device-id.mjs":*)')
  })

  it('the generated server prompt runs device-id.mjs', () => {
    expect(SKILL_SETUP).toContain('scripts/device-id.mjs')
  })

  it('the Copilot skill runs device-id.mjs with --tool copilot-cli', () => {
    const content = read('copilot-plugin/skills/tokenscope-setup/SKILL.md')
    expect(content).toContain('device-id.mjs')
    expect(content).toContain('--tool copilot-cli')
  })

  it('the provision_emit tool description sends the caller to the helper, not a file', () => {
    expect(provisionEmitDeclaration()).toContain('device-id helper')
  })
})

describe('the SERVER skill copy carries the round-1 S1 prose fix too', () => {
  it.skipIf(!HAS_SKILL_SOURCE)('the skill source no longer defers to "the authoritative command"', () => {
    expect(read(SKILL_SOURCE_MD)).not.toMatch(/authoritative command/i)
  })

  it('the generated prompt no longer defers to "the authoritative command"', () => {
    expect(SKILL_SETUP).not.toMatch(/authoritative command/i)
  })

  it('the generated prompt documents a FIXED redeem invocation (--handoff-code only)', () => {
    expect(SKILL_SETUP).toContain('--handoff-code')
    expect(SKILL_SETUP).not.toContain('--redeem-url')
    expect(SKILL_SETUP).not.toContain('--api-base')
  })
})
