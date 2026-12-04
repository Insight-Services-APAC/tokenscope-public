// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { classifyQuerySource, querySourceLabel } from '../../../shared/usage/query-source'

const CLAUDE_MAIN = [
  'repl_main_thread',
  'repl_main_thread:outputStyle:custom',
  'repl_main_thread:outputStyle:Concise',
  'repl_main_thread:outputStyle:Proactive',
  'repl_main_thread:outputStyle:Explanatory',
  'repl_main_thread:outputStyle:Learning',
  'sdk',
  'agent:custom',
  'agent:default',
  'agent:builtin',
  'hook_agent',
]

const CLAUDE_AUX = [
  'compact',
  'hook_prompt',
  'side_question',
  'web_search_tool',
  'web_fetch_apply',
  'repl_sampling',
  'auto_mode',
  'compact_fab_check',
  'auto_mode_critique',
  'auto_mode_setup_propose',
  'chrome_mcp',
]

describe('classifyQuerySource — Claude Code wire vocabulary', () => {
  it('classifies every conversation/subagent token as main', () => {
    for (const v of CLAUDE_MAIN) expect(classifyQuerySource(v), v).toBe('main')
  })

  it('classifies every auxiliary token as aux', () => {
    for (const v of CLAUDE_AUX) expect(classifyQuerySource(v), v).toBe('aux')
  })

  it('matches repl_main_thread by PREFIX — an output style must not fall out of main', () => {
    expect(classifyQuerySource('repl_main_thread:outputStyle:Concise')).toBe('main')
  })
})

describe('classifyQuerySource — the Copilot transcoder lane', () => {
  it("keeps the literal 'main' the transcoder emits, and 'auto' as aux", () => {
    expect(classifyQuerySource('main')).toBe('main')
    expect(classifyQuerySource('auto')).toBe('aux')
  })
})

describe('classifyQuerySource — absent signal is NOT overhead', () => {
  it('treats null/undefined/blank as unknown, never as aux', () => {
    expect(classifyQuerySource(null)).toBe('unknown')
    expect(classifyQuerySource(undefined)).toBe('unknown')
    expect(classifyQuerySource('')).toBe('unknown')
    expect(classifyQuerySource('   ')).toBe('unknown')
  })

  it('treats a stringified nullish as unknown — a capture defect is not a lane', () => {
    expect(classifyQuerySource('null')).toBe('unknown')
    expect(classifyQuerySource('undefined')).toBe('unknown')
  })

  it('tolerates casing and surrounding whitespace', () => {
    expect(classifyQuerySource('  REPL_MAIN_THREAD  ')).toBe('main')
    expect(classifyQuerySource('Main')).toBe('main')
  })
})

describe('classifyQuerySource — unrecognised values', () => {
  it('defaults to aux so a NEW Anthropic overhead lane counts without a code change', () => {
    expect(classifyQuerySource('some_future_harness_lane')).toBe('aux')
  })
})

describe('querySourceLabel', () => {
  it('gives the main thread and subagents different plain labels', () => {
    expect(querySourceLabel('repl_main_thread')).toBe('Your conversation')
    expect(querySourceLabel('repl_main_thread:outputStyle:Concise')).toBe('Your conversation')
    expect(querySourceLabel('main')).toBe('Your conversation')
    expect(querySourceLabel('agent:custom')).toBe('Subagents')
    expect(querySourceLabel('agent:builtin')).toBe('Subagents')
    expect(querySourceLabel(null)).toBe('Unknown')
  })

  it('names the harness lanes in words', () => {
    expect(querySourceLabel('compact')).toBe('Compacting the conversation')
    expect(querySourceLabel('compact_fab_check')).toBe('Compacting the conversation')
    expect(querySourceLabel('away_summary')).toBe('Summary while you were away')
    expect(querySourceLabel('prompt_suggestion')).toBe('Prompt suggestions')
  })

  it('never shows a code token: every known and unknown source reads as words', () => {
    for (const v of [...CLAUDE_MAIN, ...CLAUDE_AUX, 'away_summary', 'prompt_suggestion', 'auto', 'some_future_harness_lane']) {
      const label = querySourceLabel(v)
      expect(label, v).not.toMatch(/[_:]/)
      expect(label, v).toMatch(/^[A-Z][a-z]/)
    }
    expect(querySourceLabel('some_future_harness_lane')).toBe('Other background work')
  })

  it('keeps the five harness rows distinct from each other', () => {
    const labels = [
      querySourceLabel('repl_main_thread'),
      querySourceLabel('agent:custom'),
      querySourceLabel('compact'),
      querySourceLabel('away_summary'),
      querySourceLabel('prompt_suggestion'),
    ]
    expect(new Set(labels).size).toBe(5)
  })
})
