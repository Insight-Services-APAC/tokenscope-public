// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ConnectClientGuide from '../../../app/components/connect/ConnectClientGuide.vue'
import { buildGuide, desktopInstallPrompt } from '../../../app/components/connect/connect-guides'
import {
  DEFAULT_CLIENT_CONNECTION,
  ORIGIN_NOT_PINNED_REASON,
  COPILOT_PLUGIN_BUNDLED_ORIGIN,
  managedSettingsJson,
  servedPluginSettings,
  type ConnectConfig,
  type ConnectGuideKind,
} from '../../../shared/connect'

const PLUGIN_BUNDLED_ORIGIN = COPILOT_PLUGIN_BUNDLED_ORIGIN

const global = { stubs: { Icon: true, UiCodeBlock: { props: ['code'], template: '<pre>{{ code }}</pre>' } } }

function cfg(over: Partial<ConnectConfig> = {}): ConnectConfig {
  const origin = 'origin' in over ? over.origin! : PLUGIN_BUNDLED_ORIGIN
  return {
    ...DEFAULT_CLIENT_CONNECTION,
    enabledClients: [...DEFAULT_CLIENT_CONNECTION.enabledClients],
    origin,
    originMissingReason: origin ? null : ORIGIN_NOT_PINNED_REASON,
    mcpUrl: origin ? `${origin}/api/v1/mcp` : null,
    claudeBundledOrigin: PLUGIN_BUNDLED_ORIGIN,
    copilotBundledOrigin: PLUGIN_BUNDLED_ORIGIN,
    claudeMarketplaceUrl: null,
    ...over,
  }
}

function render(kind: ConnectGuideKind, config: ConnectConfig | null, failed = false) {
  return mount(ConnectClientGuide, { props: { kind, config, failed }, global })
}

function commands(w: ReturnType<typeof render>): string[] {
  return w.findAll('pre').map((p) => p.text())
}

function stepCommands(w: ReturnType<typeof render>): string[] {
  return w.findAll('[data-testid="connect-step"] pre').map((p) => p.text())
}

function titles(w: ReturnType<typeof render>): string[] {
  return w.findAll('[data-testid="connect-step"] > div > span:first-child').map((s) => s.text())
}

function visibleText(w: ReturnType<typeof render>): string {
  const clone = w.element.cloneNode(true) as HTMLElement
  for (const el of clone.querySelectorAll('details, pre, code')) el.remove()
  const parts: string[] = []
  const walk = (n: Node) => {
    if (n.nodeType === 3) parts.push(n.textContent ?? '')
    n.childNodes.forEach(walk)
  }
  walk(clone)
  return parts.join(' ')
}

const JARGON = /\b(OTel|OAuth|emit|emitting|bearer|loopback|provision|MCP|telemetry|scope)\b/i
const IDENTIFIER = /\b[a-z]+[A-Z]\w*\b/
const ALLOWED_SETTING = 'appPublicOrigin'

function expectPlain(text: string) {
  const prose = text.replaceAll(ALLOWED_SETTING, '').replaceAll('macOS', '')
  expect(prose).not.toMatch(JARGON)
  expect(prose).not.toMatch(IDENTIFIER)
}

describe('ConnectClientGuide — default config', () => {
  it('Claude: five plain steps with the exact commands, no registration step', () => {
    const w = render('claude-cli', cfg())
    expect(titles(w)).toEqual([
      '1. Install the plugin',
      '2. Sign in',
      '3. Turn on tracking',
      '4. Restart Claude Code',
      '5. Check it works',
    ])
    expect(stepCommands(w)).toEqual([
      '/plugin marketplace add Insight-Services-APAC/tokenscope-public',
      '/plugin install tokenscope@tokenscope',
      '/mcp',
      '/tokenscope:setup',
      '/tokenscope:status',
    ])
    expect(commands(w).at(-1)).toBe(PLUGIN_BUNDLED_ORIGIN)
    expect(w.text()).not.toContain('claude mcp add')
  })

  it('Claude: says where, how long, which scope to pick and what done looks like', () => {
    const w = render('claude-cli', cfg())
    const text = w.text()
    expect(text).toContain('About 5 minutes · once per computer')
    expect(text).toContain('Connect Claude Code')
    expect(text).toContain('Do every step in Claude Code, in a terminal.')
    expect(text).toContain('When asked, choose Install for you.')
    expect(text).toContain('Green means you’re done.')
    expect(w.findAll('[data-testid="connect-step"] .uppercase')).toHaveLength(0)
  })

  it('Copilot: four steps, each marked with where it happens', () => {
    const w = render('copilot-cli', cfg())
    expect(titles(w)).toEqual([
      '1. Install the plugin',
      '2. Sign in and turn on tracking',
      '3. Restart Copilot',
      '4. Check it works',
    ])
    expect(w.findAll('[data-testid="connect-step"] .uppercase').map((b) => b.text())).toEqual([
      'In a terminal',
      'In Copilot',
      'In a terminal',
      'In Copilot',
    ])
    expect(w.text()).toContain('tokenscope-setup')
    expect(w.text()).toContain('Status says your usage is untagged:')
    expect(w.text()).toMatch(/untagged:\s*run the\s*project\s*skill/)
    expect(w.text()).toContain('Status says it isn’t sending:')
    expect(w.text()).toContain('type / and run the TokenScope status skill.')
    expect(w.text()).not.toContain('tokenscope-status')
    expect(stepCommands(w)).toEqual([
      'copilot plugin marketplace add Insight-Services-APAC/tokenscope-public',
      'copilot plugin install tokenscope-copilot@tokenscope',
    ])
  })

  it('Codex: six steps built from the policy and the page origin', () => {
    const w = render('codex', cfg({ origin: 'https://ts.acme.example', marketplaceRef: 'v1.2.0', codexPlugin: 'acme-codex', marketplaceName: 'acme-ts' }))
    expect(titles(w)).toEqual([
      '1. Add the plugin marketplace',
      '2. Install the plugin',
      '3. Register this server',
      '4. Sign in and enrol this device',
      '5. Activate and approve the hooks',
      '6. Check it works',
    ])
    expect(stepCommands(w)).toEqual([
      'codex plugin marketplace add Insight-Services-APAC/tokenscope-public --ref v1.2.0',
      'codex plugin add acme-codex@acme-ts',
      'codex mcp add tokenscope --url https://ts.acme.example/api/v1/mcp',
      'codex mcp login tokenscope',
      '$tokenscope-codex-setup https://ts.acme.example',
      '$tokenscope-codex-status',
    ])
    const text = w.text()
    expect(text).toContain('Node.js 24')
    expect(text).toContain('Windows is not supported yet')
    expect(text).toContain('gh auth login')
    expect(text).toContain('four TokenScope hooks')
    expect(text).toContain('Adding the marketplace says access denied')
    expect(text).toContain('codex plugin marketplace upgrade acme-ts')
  })

  it('Codex: no ref flag when unpinned, and no commands that need an unknown server address', () => {
    const w = render('codex', cfg({ origin: null }))
    expect(stepCommands(w)).toEqual([
      'codex plugin marketplace add Insight-Services-APAC/tokenscope-public',
      'codex plugin add tokenscope@tokenscope',
      '$tokenscope-codex-status',
    ])
    expect(w.text()).toContain('no server address set')
  })

  it('Codex: a deployment that did not offer it shows the not-turned-on note', () => {
    const w = render('codex', cfg({ enabledClients: ['claude-code'] }))
    expect(w.find('[data-testid="connect-client-disabled"]').exists()).toBe(true)
    expect(w.find('[data-testid="connect-step"]').exists()).toBe(false)
  })

  it('uses the shipped colon-form setup command, not a dashed form', () => {
    const text = render('claude-cli', cfg()).text()
    expect(text).toContain('/tokenscope:setup')
    expect(text).not.toContain('/tokenscope-setup')
  })
})

describe('ConnectClientGuide — plain steps, reasons behind "More detail" (#418)', () => {
  it.each([
    ['claude-cli', cfg()],
    ['claude-cli', cfg({ origin: 'https://tokenscope.acme.example' })],
    ['copilot-cli', cfg()],
    ['copilot-cli', cfg({ origin: 'https://tokenscope.acme.example' })],
    ['claude-cli', cfg({ origin: null })],
    ['copilot-cli', cfg({ origin: null })],
    ['claude-cli', cfg({ claudeBundledOrigin: '', origin: null, mcpUrl: null })],
    [
      'claude-desktop',
      cfg({
        origin: 'https://tokenscope.acme.example',
        claudeMarketplaceUrl: 'https://tokenscope.acme.example/api/v1/plugin/marketplace.json',
      }),
    ],
  ] as const)('%s: no jargon anywhere a reader looks before expanding', (client, config) => {
    const w = render(client, config)
    const text = visibleText(w)
    expect(text).toContain(buildGuide(client, config).lead.join(''))
    if (client !== 'copilot-cli') expect(text).toContain('nothing else to install')
    if (!config.origin) expect(text).toContain(ALLOWED_SETTING)
    expectPlain(text)
  })

  it('the real origin-missing alert passes the same check', () => {
    expectPlain(ORIGIN_NOT_PINNED_REASON)
    expect(ORIGIN_NOT_PINNED_REASON).toContain(ALLOWED_SETTING)
  })

  it('the reasons are kept, collapsed, not deleted', () => {
    const w = render('claude-cli', cfg())
    const details = w.findAll('[data-testid="connect-step-detail"]')
    expect(details.length).toBeGreaterThan(0)
    for (const d of details) {
      expect(d.element.tagName).toBe('DETAILS')
      expect(d.attributes('open')).toBeUndefined()
      expect(d.find('summary').text()).toMatch(/^More detail about \d+\. /)
    }
    const text = w.text()
    expect(text).toContain('user scope')
    expect(text).toContain('Installing the plugin does not sign you in.')
    expect(text).toContain('reads the tracking settings only when it starts')
    expect(text).toContain('never passes through the chat')
  })

  it('troubleshooting is one collapsed panel holding the edge cases and this deployment’s server', () => {
    const w = render('claude-cli', cfg())
    const t = w.find('[data-testid="connect-troubleshooting"]')
    expect(t.element.tagName).toBe('DETAILS')
    expect(t.attributes('open')).toBeUndefined()
    expect(t.find('summary').text()).toBe('Trouble connecting?')
    expect(t.text()).toContain('winget install OpenJS.NodeJS.LTS')
    expect(t.text()).toContain(
      'Without it, a plugin update doesn’t update your tracking settings, so run /tokenscope:setup again after each update.',
    )
    expect(t.text()).toContain('URL is unset or invalid')
    expect(t.text()).toContain('restart once more if you see a “superseded device enrolment” warning')
    expect(t.find('[data-testid="connect-server-url"]').text()).toBe(PLUGIN_BUNDLED_ORIGIN)
  })
})

describe('ConnectClientGuide — rendered from the deployment config', () => {
  const other = 'https://tokenscope.acme.example'

  it('shows the server URL and names the marketplace source', () => {
    const w = render('claude-cli', cfg({ origin: other, marketplaceSource: 'acme/ts-plugins', marketplaceRef: 'v2' }))
    expect(w.find('[data-testid="connect-server-url"]').text()).toBe(other)
    expect(w.find('[data-testid="connect-marketplace"]').text()).toContain('acme/ts-plugins')
    expect(w.find('[data-testid="connect-marketplace"]').text()).toContain('v2')
    expect(commands(w)).toContain('/plugin marketplace add acme/ts-plugins#v2')
  })

  it('Claude: a non-default origin adds a "point the plugin" step (user plugin option) and renumbers', () => {
    const w = render('claude-cli', cfg({ origin: other }))
    expect(titles(w)[1]).toBe('2. Point the plugin at this deployment')
    expect(titles(w).at(-1)).toBe('6. Check it works')
    expect(stepCommands(w)[2]).toBe(other)
    expect(w.text()).toContain('Configure options')
    expect(w.text()).toContain('TokenScope server URL')
    const step = w.findAll('[data-testid="connect-step"]')[1]!
    const notes = step.findAll(':scope > p').map((p) => p.text())
    expect(notes).toContain('Needs Claude Code 2.1.207 or later.')
    expect(notes).toContain(
      `Older Claude Code? In a terminal, run: claude mcp add --transport http --scope user tokenscope ${other}/api/v1/mcp`,
    )
    expect(step.find('details').text()).not.toContain('claude mcp add')
  })

  it('Copilot: a non-default origin adds a copilot mcp add step', () => {
    const w = render('copilot-cli', cfg({ origin: other }))
    expect(titles(w)[1]).toBe('2. Point the plugin at this deployment')
    expect(stepCommands(w)).toContain(`copilot mcp add --transport http tokenscope ${other}/api/v1/mcp`)
    expect(titles(w).at(-1)).toBe('5. Check it works')
  })

  it('Copilot: a pinned ref is not silently dropped — the guide says Copilot cannot pin', () => {
    const w = render('copilot-cli', cfg({ marketplaceRef: 'v2' }))
    expect(commands(w)).toContain('copilot plugin marketplace add Insight-Services-APAC/tokenscope-public')
    expect(w.text()).toContain('no documented way to pin')
  })

  it('a missing origin is stated, never invented, and no registration step is offered', () => {
    const w = render('claude-cli', cfg({ origin: null }))
    expect(w.find('[data-testid="connect-origin-missing"]').text()).toContain('appPublicOrigin')
    expect(w.find('[data-testid="connect-server-url"]').exists()).toBe(false)
    expect(w.text()).not.toContain('mcp add')
  })

  it('a client the admin has not enabled shows a notice instead of steps', () => {
    const w = render('copilot-cli', cfg({ enabledClients: ['claude-code'] }))
    expect(w.find('[data-testid="connect-client-disabled"]').exists()).toBe(true)
    expect(commands(w)).toEqual([])
  })

  it('a failed config fetch says so instead of showing guessed instructions', () => {
    const w = render('claude-cli', null, true)
    expect(w.find('[data-testid="connect-config-error"]').exists()).toBe(true)
    expect(commands(w)).toEqual([])
  })

  it('shows the support link when one is set', () => {
    const w = render('claude-cli', cfg({ supportUrl: 'https://help.acme.example/ts' }))
    expect(w.find('a[href="https://help.acme.example/ts"]').exists()).toBe(true)
  })
})

describe('ConnectClientGuide — a Claude plugin build that ships without a server (the public build)', () => {
  const placeholder = 'https://tokenscope.example.com'
  const pub = (over: Partial<ConnectConfig> = {}) =>
    cfg({ claudeBundledOrigin: '', copilotBundledOrigin: placeholder, ...over })

  it('always shows the "point the plugin" step, even when the origin equals the Copilot host', () => {
    const w = render('claude-cli', pub({ origin: placeholder, mcpUrl: `${placeholder}/api/v1/mcp` }))
    expect(titles(w)[1]).toBe('2. Point the plugin at this deployment')
    expect(w.text()).toContain('ships without a server')
    expect(w.text()).not.toContain('built-in server')
    expect(stepCommands(w)).toContain(placeholder)
    const copilot = render('copilot-cli', pub({ origin: placeholder, mcpUrl: `${placeholder}/api/v1/mcp` }))
    expect(titles(copilot)).not.toContain('2. Point the plugin at this deployment')
  })

  it('with no known origin the step still appears, without inventing a URL', () => {
    const w = render('claude-cli', pub({ origin: null, mcpUrl: null }))
    expect(titles(w)[1]).toBe('2. Point the plugin at this deployment')
    expect(w.text()).toContain('Ask your administrator for the address.')
    expect(w.text()).not.toContain('mcp add')
    expect(commands(w)).not.toContain('')
  })
})

describe('ConnectClientGuide — the deployment serves its own marketplace', () => {
  const origin = 'https://tokenscope.acme.example'
  const served = `${origin}/api/v1/plugin/marketplace.json`
  const cfgServed = (over: Partial<ConnectConfig> = {}) =>
    cfg({ origin, mcpUrl: `${origin}/api/v1/mcp`, claudeBundledOrigin: '', claudeMarketplaceUrl: served, ...over })

  it('Claude: step 1 is the URL, and there is no "point the plugin" step', () => {
    const w = render('claude-cli', cfgServed())
    expect(titles(w)).toEqual([
      '1. Install the plugin',
      '2. Sign in',
      '3. Turn on tracking',
      '4. Restart Claude Code',
      '5. Check it works',
    ])
    expect(stepCommands(w).slice(0, 2)).toEqual([`/plugin marketplace add ${served}`, '/plugin install tokenscope@tokenscope'])
    expect(w.text()).toContain('2.1.224')
  })

  it('Claude: Git is the troubleshooting fallback, with the server-URL step it needs', () => {
    const w = render('claude-cli', cfgServed())
    const trouble = w.find('[data-testid="connect-troubleshooting"]').text()
    expect(trouble).toContain('/plugin marketplace add Insight-Services-APAC/tokenscope-public')
    expect(trouble).toContain('/plugin install tokenscope@tokenscope')
    expect(trouble).toContain(`set TokenScope server URL to ${origin}`)
    expect(trouble).toContain('/plugin marketplace remove tokenscope')
    expect(trouble.indexOf('first. Then run /plugin marketplace add Insight')).toBeGreaterThan(-1)
    expect(stepCommands(w).join(' ')).not.toContain('Insight-Services-APAC/tokenscope-public')
    const footer = w.find('[data-testid="connect-marketplace"]').text()
    expect(footer).toContain(`comes from this deployment’s marketplace ${served}`)
    expect(footer).toContain('The Git fallback uses Insight-Services-APAC/tokenscope-public')
  })

  it('Claude: a Git build that already names this server needs no server-URL step in the fallback', () => {
    const w = render('claude-cli', cfgServed({ claudeBundledOrigin: origin }))
    expect(w.find('[data-testid="connect-troubleshooting"]').text()).not.toContain('set TokenScope server URL')
  })

  it('Copilot is unchanged: its marketplace is Git', () => {
    expect(stepCommands(render('copilot-cli', cfgServed()))).toEqual(stepCommands(render('copilot-cli', cfgServed({ claudeMarketplaceUrl: null }))))
  })
})

describe('ConnectClientGuide — Claude Desktop', () => {
  const origin = 'https://tokenscope.acme.example'
  const served = `${origin}/api/v1/plugin/marketplace.json`
  const cfgServed = (over: Partial<ConnectConfig> = {}) =>
    cfg({ origin, mcpUrl: `${origin}/api/v1/mcp`, claudeMarketplaceUrl: served, ...over })

  it('installs through settings, not /plugin: the app’s marketplace form takes only Git hosts', () => {
    const w = render('claude-desktop', cfgServed())
    expect(w.find('[data-testid="connect-claude-desktop"]').exists()).toBe(true)
    expect(w.text()).toContain('Connect Claude Desktop')
    expect(titles(w)).toEqual([
      '1. Add TokenScope to Claude',
      '2. Restart the Claude app',
      '3. Sign in',
      '4. Turn on tracking',
      '5. Restart the Claude app',
      '6. Check it works',
    ])
    const cmds = stepCommands(w)
    expect(cmds).toEqual([desktopInstallPrompt(served), '/mcp', '/tokenscope:setup', '/tokenscope:status'])
    expect(cmds.join(' ')).not.toContain('/plugin marketplace add')
    expect(cmds.join(' ')).not.toContain('/plugin install')
    expect(w.text()).toContain('TokenScope won’t appear under + → Plugins')
    expect(w.text()).toContain('select Connect')
  })

  it('the prompt carries exactly the settings that install the served plugin', () => {
    const prompt = desktopInstallPrompt(served)
    expect(JSON.parse(prompt.slice(prompt.indexOf('{')))).toEqual(servedPluginSettings(served))
    expect(servedPluginSettings(served)).toEqual({
      extraKnownMarketplaces: { tokenscope: { source: { source: 'url', url: served }, autoUpdate: true } },
      enabledPlugins: { 'tokenscope@tokenscope': true },
    })
    expect(prompt).toContain('if the CLAUDE_CONFIG_DIR environment variable is set, use $CLAUDE_CONFIG_DIR/settings.json')
    expect(prompt).toContain('otherwise use ~/.claude/settings.json')
    expect(prompt).toContain('%USERPROFILE%\\.claude\\settings.json')
    expect(prompt).toContain('Tell me which file you are editing before you change it.')
    expect(prompt).toContain(
      'Stop and tell me instead if CLAUDE_CONFIG_DIR is set by this project’s own .claude settings, is not a full path, is my home folder itself, is a file rather than a folder, is outside my home folder, or is inside a git repository',
    )
    expect(prompt.indexOf('CLAUDE_CONFIG_DIR')).toBeLessThan(prompt.indexOf('~/.claude/settings.json'))
  })

  it('says to leave Auto mode before the paste, and that Linux needs a log out after setup', () => {
    const w = render('claude-desktop', cfgServed())
    const steps = w.findAll('[data-testid="connect-step"]')
    expect(steps[0]!.text()).toContain('First switch the session out of Auto mode')
    expect(steps[0]!.text()).not.toContain('Approve the settings change when Claude asks.')
    expect(steps[4]!.text()).toContain('Linux: log out of your computer and back in instead')
    expect(w.text()).toContain('On Linux they take effect at your next login.')
  })

  it('troubleshooting names the errors the app actually shows, and offers no Git fallback', () => {
    const w = render('claude-desktop', cfgServed())
    const trouble = w.find('[data-testid="connect-troubleshooting"]').text()
    expect(trouble).toContain('“This host isn’t supported”')
    expect(trouble).toContain('a different server URL')
    expect(trouble).toContain('Cloud sessions and WSL sessions don’t load plugins')
    expect(trouble).not.toContain('/plugin marketplace add')
    const footer = w.find('[data-testid="connect-marketplace"]').text()
    expect(footer).toContain(served)
    expect(footer).not.toContain('Git fallback')
  })

  it('without a served marketplace it says so, instead of steps that need Git', () => {
    const w = render('claude-desktop', cfg())
    expect(titles(w)).toEqual([])
    expect(stepCommands(w)).toEqual([])
    expect(w.text()).toContain('can’t serve the plugin right now')
    expect(w.text()).toContain('Connect Claude Code CLI')
  })

  it('follows the Claude Code policy client', () => {
    const w = render('claude-desktop', cfgServed({ enabledClients: ['copilot-cli'] }))
    expect(w.find('[data-testid="connect-client-disabled"]').exists()).toBe(true)
  })

  it('the admin managed-settings block follows the saved policy and the served marketplace', () => {
    expect(JSON.parse(managedSettingsJson(served, ['claude-code', 'copilot-cli'])!)).toEqual(servedPluginSettings(served))
    expect(managedSettingsJson(served, ['copilot-cli'])).toBeNull()
    expect(managedSettingsJson(null, ['claude-code'])).toBeNull()
  })

  it('the CLI guide points Desktop users at their own guide', () => {
    expect(render('claude-cli', cfgServed()).find('[data-testid="connect-troubleshooting"]').text()).toContain(
      'Using the Claude app? Use Connect Claude Desktop instead.',
    )
  })
})

describe('ConnectClientGuide — accessibility', () => {
  it('the steps keep their list role, and each "More detail" names its step for screen readers', () => {
    const w = render('claude-cli', cfg())
    expect(w.find('ol').attributes('role')).toBe('list')
    const steps = w.findAll('[data-testid="connect-step"]')
    for (const step of steps) {
      const title = step.find('div > span').text()
      const summary = step.find('details summary')
      if (!summary.exists()) continue
      const hidden = summary.find('.sr-only')
      expect(hidden.text()).toBe(`about ${title}`)
    }
    expect(w.findAll('summary .sr-only').length).toBeGreaterThan(1)
  })
})

describe('ConnectClientGuide — copy (#413, #408 S9)', () => {
  it('Copilot describes the usage-extension lane, not the retired shell-rc forwarder', () => {
    const w = render('copilot-cli', cfg())
    const text = w.text()
    expect(text).not.toContain('usage forwarder')
    expect(text).not.toContain('new terminal')
    expect(text).not.toContain('new shell')
    expect(text).toContain('usage extension')
    expect(titles(w)).toContain('3. Restart Copilot')
  })

  it('Claude carries a one-line prerequisite per platform', () => {
    expect(render('claude-cli', cfg()).find('[data-testid="connect-prerequisites"]').text()).toBe(
      'Windows: nothing else to install. macOS / Linux: needs Node.js.',
    )
  })
})

describe('accent colours', () => {
  const contrastOnWhite = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }) as [number, number, number]
    return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05)
  }

  it('the check itself tells the old accent from a readable one', () => {
    expect(contrastOnWhite('#D97757')).toBeLessThan(4.5)
    expect(contrastOnWhite('#000000')).toBeCloseTo(21, 5)
  })

  for (const kind of ['claude-desktop', 'claude-cli', 'copilot-cli', 'codex'] as ConnectGuideKind[]) {
    it(`${kind}: text in the accent, and white text on it, read at 4.5:1 or better`, () => {
      const source = readFileSync(resolve(process.cwd(), 'app/components/connect/ConnectClientGuide.vue'), 'utf8')
      const head = new RegExp(`'?${kind}'?: \\{[^}]*accent: '(#[0-9A-Fa-f]{6})'`).exec(source)?.[1]
      expect(head).toBeDefined()
      expect(contrastOnWhite(head!)).toBeGreaterThanOrEqual(4.5)
      expect(buildGuide(kind, cfg()).accent).toBe(head)
    })
  }
})
