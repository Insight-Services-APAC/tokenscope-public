import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

export const ROOT = join(__dirname, '..', '..', '..')

const SPEND_TABLES = [
  'provider_usage_fact', 'v_provider_usage_fact_current', 'attribution_record', 'attribution_aggregate',
  'v_complete_usage', 'v_resolved_usage', 'v_resolved_usage_current', 'usage_rollup_daily', 'v_usage_rollup_current',
  'unaccounted_usage', 'unaccounted_usage_model', 'v_copilot_surface_daily', 'reconciliation_record',
  'actual_spend', 'copilot_pool_bill',
]

// why(invariant): these derive spend from the tables above and are read as spend; the list is reviewed and extended when a view is added.
export const DERIVED_SPEND_SOURCES = ['billed_unit_daily', 'v_bill_line', 'v_teammate_usage_daily', 'my_openai_bill_lines']
const DERIVED_PATTERNS = ['v_finance_[a-z_]+']

const camel = (s: string): string => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
const names = [...SPEND_TABLES, ...DERIVED_SPEND_SOURCES]
const NAME = new RegExp(
  `\\b(?:${[...names, ...names.map(camel).filter((c) => !c.startsWith('v') || true), ...DERIVED_PATTERNS].join('|')})\\b`,
  'g',
)

const DECL = /(?:^|\n)\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)|(?:^|\n)\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*(?::[^=\n]+)?=/g

export function walk(dir: string, exts: readonly string[], out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.nuxt' || name === '.output') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, exts, out)
    else if (exts.some((e) => p.endsWith(e)) && !p.endsWith('.gen.ts') && !p.endsWith('.d.ts')) out.push(p)
  }
  return out
}

export const rel = (p: string): string => relative(ROOT, p).split('\\').join('/')

export function sourceFiles(): string[] {
  return ['server', 'shared', 'app'].flatMap((d) => walk(join(ROOT, d), ['.ts', '.vue'])).map(rel).sort()
}

function labelAt(text: string, offset: number): string {
  let label = '(module)'
  DECL.lastIndex = 0
  for (let m = DECL.exec(text); m && m.index <= offset; m = DECL.exec(text)) label = m[1] ?? m[2] ?? label
  return label
}

export function countSpendNames(text: string): number {
  NAME.lastIndex = 0
  return (text.match(NAME) ?? []).length
}

export function scanSpendReads(): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  for (const f of sourceFiles()) {
    const text = readFileSync(join(ROOT, f), 'utf8')
    NAME.lastIndex = 0
    for (let m = NAME.exec(text); m; m = NAME.exec(text)) {
      const labels = out.get(f) ?? new Map<string, number>()
      const label = labelAt(text, m.index)
      labels.set(label, (labels.get(label) ?? 0) + 1)
      out.set(f, labels)
    }
  }
  return out
}

const PROVIDER_NAMES = [
  'copilot-cli', 'copilot-agent', 'copilot-app', 'm365-copilot', 'codex', 'claude-code', 'claude-ai', 'claude-cowork',
  'claude-office', 'claude-chrome', 'claude-design', 'claude-slack', 'claude-other', 'code-review', 'coding-agent',
]
const PROVIDER_IDENTIFIERS = [
  'COPILOT_CLI_TOOL', 'COPILOT_AGENT_TOOL', 'COPILOT_APP_TOOL', 'M365_COPILOT_TOOL', 'CODEX_TOOL', 'CLAUDE_CODE_TOOL',
  'CLAUDE_OTHER_TOOL', 'NON_CODE_CLAUDE_TOOLS', 'INGEST_ONLY_USAGE_TOOLS', 'GITHUB_USAGE_TOOLS', 'GITHUB_USAGE_VIEW_TOOLS',
  'COPILOT_SURFACES', 'COPILOT_SURFACE_LABELS', 'isNonCodeClaudeTool',
]
// why(invariant): a decision on a provider family (a tool compared with github, anthropic, microsoft, openai) or on a surface (a surface compared with a literal) is a provider decision as much as a tool name is, so the ratchet counts the comparison as well as the quoted tool.
const FAMILY_IDS = ['github', 'anthropic', 'microsoft', 'openai']
const SURFACE_IDS = ['interactive', 'code-review', 'coding-agent']
const OP = '(?:===?|!==?|<>|=)'
const FAMILY_COMPARE = `\\btool\\s*${OP}\\s*['"\`](?:${FAMILY_IDS.join('|')})['"\`]`
const SURFACE_COMPARE = `\\bsurface\\s*${OP}\\s*['"\`](?:${SURFACE_IDS.join('|')})['"\`]`
const PROVIDER = new RegExp(
  `(?<=['"\`])(?:${PROVIDER_NAMES.join('|')})(?=['"\`])|\\b(?:${PROVIDER_IDENTIFIERS.join('|')})\\b|${FAMILY_COMPARE}|${SURFACE_COMPARE}`,
  'g',
)

// why(invariant): the table itself and the files that DEFINE a provider's names are where those names belong.
export const PROVIDER_NAME_HOMES = new Set([
  'shared/usage/provider-capabilities.ts',
  'shared/usage/surface.ts',
  'shared/usage/github-surface.ts',
  'shared/usage/copilot-surface.ts',
  'shared/usage/microsoft-surface.ts',
  'shared/usage/openai-surface.ts',
  'shared/usage/provider-family.ts',
])

export function countProviderNames(text: string): number {
  PROVIDER.lastIndex = 0
  return (text.match(PROVIDER) ?? []).length
}

export function scanProviderNames(): Map<string, number> {
  const out = new Map<string, number>()
  for (const f of sourceFiles()) {
    if (PROVIDER_NAME_HOMES.has(f)) continue
    const n = countProviderNames(readFileSync(join(ROOT, f), 'utf8'))
    if (n > 0) out.set(f, n)
  }
  return out
}

export interface SpendBaselineEntry {
  class: 'module' | 'writer' | 'archive' | 'admin-diag' | 'incidental' | 'to-migrate'
  reason?: string
  count?: number
  labels?: Record<string, number>
}

export const SPEND_RULE =
  'read spend through server/usage/spend; if it cannot answer your question, extend it'

export function checkSpendReads(
  scan: ReadonlyMap<string, ReadonlyMap<string, number>>,
  baseline: Readonly<Record<string, SpendBaselineEntry>>,
): string[] {
  const problems: string[] = []
  for (const [file, labels] of scan) {
    const total = [...labels.values()].reduce((a, b) => a + b, 0)
    const entry = baseline[file]
    if (!entry) {
      problems.push(`${file}: new file naming a spend table or view (${total}); ${SPEND_RULE}`)
      continue
    }
    if (entry.class === 'to-migrate') {
      if (total > (entry.count ?? 0)) problems.push(`${file}: names spend ${total} times, baseline ${entry.count}; ${SPEND_RULE}`)
      if (total < (entry.count ?? 0)) problems.push(`${file}: names spend ${total} times, baseline ${entry.count}; lower the baseline`)
      continue
    }
    if (!entry.reason) problems.push(`${file}: exception without a reason`)
    for (const [label, n] of labels) {
      const allowed = entry.labels?.[label]
      if (allowed === undefined) problems.push(`${file}: new statement "${label}" in a ${entry.class} file; ${SPEND_RULE}`)
      else if (n > allowed) problems.push(`${file}: "${label}" names spend ${n} times, baseline ${allowed}; ${SPEND_RULE}`)
      else if (n < allowed) problems.push(`${file}: "${label}" names spend ${n} times, baseline ${allowed}; lower the baseline`)
    }
    for (const label of Object.keys(entry.labels ?? {})) {
      if (!labels.has(label)) problems.push(`${file}: baseline statement "${label}" is gone; remove it`)
    }
  }
  for (const file of Object.keys(baseline)) {
    if (!scan.has(file)) problems.push(`${file}: baseline row for a file that no longer names spend; remove it`)
  }
  return problems
}

export function checkProviderNames(
  scan: ReadonlyMap<string, number>,
  baseline: Readonly<Record<string, number>>,
): string[] {
  const problems: string[] = []
  const rule = 'what a provider can report is a field in shared/usage/provider-capabilities.ts; extend the table, do not branch on a provider name'
  for (const [file, n] of scan) {
    const allowed = baseline[file]
    if (allowed === undefined) problems.push(`${file}: names a provider's tool or surface ${n} times, baseline none; ${rule}`)
    else if (n > allowed) problems.push(`${file}: names a provider ${n} times, baseline ${allowed}; ${rule}`)
    else if (n < allowed) problems.push(`${file}: names a provider ${n} times, baseline ${allowed}; lower the baseline`)
  }
  for (const file of Object.keys(baseline)) {
    if (!scan.has(file)) problems.push(`${file}: baseline row for a file that no longer names a provider; remove it`)
  }
  return problems
}
