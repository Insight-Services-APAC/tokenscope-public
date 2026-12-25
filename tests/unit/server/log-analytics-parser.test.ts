// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  parseLogAnalyticsRows,
  parseSignalRows,
  emptyParseCounters,
  buildSessionUsageKql,
  buildSessionUsageKqlGenAI,
  KQL_PROJECTED_COLUMNS,
} from '../../../server/azure/reader'

const COLS = ['TokenscopeSessionId', 'Model', 'TokenType', 'Tokens', 'TsEvent', 'SourceRunId']

describe('parseLogAnalyticsRows', () => {
  it('maps a LAW table to UsageRecords (one per token type)', () => {
    const ts = new Date('2026-06-01T00:00:00Z')
    const rows = [
      ['sid-1', 'claude-opus-4-8', 'input', 1856, ts, 'req_1'],
      ['sid-1', 'claude-opus-4-8', 'output', 4, ts, 'req_1'],
      ['sid-1', 'claude-opus-4-8', 'cache-read', 17308, ts, 'req_1'],
    ]
    const out = parseLogAnalyticsRows(COLS, rows)
    expect(out).toHaveLength(3)
    expect(out[0]).toEqual({
      tokens: 1856,
      tokenType: 'input',
      model: 'claude-opus-4-8',
      tsEvent: '2026-06-01T00:00:00.000Z',
      sourceRunId: 'req_1',
    })
    expect(out[2]!.tokenType).toBe('cache-read')
    expect(out[2]!.tokens).toBe(17308)
  })

  it('is column-order independent (keyed by name)', () => {
    const reordered = ['Tokens', 'TokenType', 'TsEvent', 'Model', 'SourceRunId', 'TokenscopeSessionId']
    const out = parseLogAnalyticsRows(reordered, [[500, 'output', '2026-06-01T00:00:00Z', 'm', 'r', 's']])
    expect(out[0]).toMatchObject({ tokens: 500, tokenType: 'output', model: 'm', sourceRunId: 'r' })
  })

  it('skips rows with zero/empty tokens or missing token type', () => {
    const out = parseLogAnalyticsRows(COLS, [
      ['s', 'm', 'input', 0, '2026-06-01T00:00:00Z', 'r'], // zero → skip
      ['s', 'm', '', 100, '2026-06-01T00:00:00Z', 'r'], // no type → skip
      ['s', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r'], // keep
    ])
    expect(out).toHaveLength(1)
    expect(out[0]!.tokens).toBe(100)
  })

  it('tolerates string-typed token counts + missing SourceRunId', () => {
    const out = parseLogAnalyticsRows(['TokenType', 'Tokens', 'Model', 'TsEvent'], [
      ['input', '442', 'm', '2026-06-01T00:00:00Z'],
    ])
    expect(out[0]!.tokens).toBe(442)
    expect(out[0]!.sourceRunId).toBeUndefined()
  })

  it('ING-9: skips + counts rows with a missing/unparseable TsEvent instead of fabricating now()', () => {
    const rows = [
      ['s', 'm', 'input', 100, null, 'r'], // null ts → skip
      ['s', 'm', 'input', 100, 'not-a-date', 'r'], // unparseable → skip
      ['s', 'm', 'input', 100, '', 'r'], // empty → skip
      ['s', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r'], // keep
    ]
    const counters = { skippedNoTimestamp: 0 }
    const out = parseLogAnalyticsRows(COLS, rows, counters)
    expect(out).toHaveLength(1)
    expect(out[0]!.tsEvent).toBe('2026-06-01T00:00:00Z')
    expect(counters.skippedNoTimestamp).toBe(3)

    const counters2 = { skippedNoTimestamp: 0 }
    const out2 = parseLogAnalyticsRows(COLS, rows, counters2)
    expect(out2).toEqual(out)
    expect(counters2.skippedNoTimestamp).toBe(3)
  })

  it('mig 0045: surfaces QuerySource + LawCostUsd when present, omits them otherwise', () => {
    const cols = [...COLS, 'QuerySource', 'LawCostUsd']
    const out = parseLogAnalyticsRows(cols, [
      ['sid-1', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r', 'main', 0.0123],
      ['sid-1', 'm', 'output', 5, '2026-06-01T00:00:00Z', 'r', 'side_question', '0.0004'],
    ])
    expect(out[0]!.querySource).toBe('main')
    expect(out[0]!.lawCostUsd).toBe(0.0123)
    expect(out[1]!.querySource).toBe('side_question')
    expect(out[1]!.lawCostUsd).toBe(0.0004)

    const legacy = parseLogAnalyticsRows(COLS, [['s', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r']])
    expect(legacy[0]!.querySource).toBeUndefined()
    expect(legacy[0]!.lawCostUsd).toBeUndefined()
    const empty = parseLogAnalyticsRows(cols, [['s', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r', '', '']])
    expect(empty[0]!.querySource).toBeUndefined()
    expect(empty[0]!.lawCostUsd).toBeUndefined()
  })

  it('surfaces the emitted ProjectCodeHash (ADR-0004 B′) when present, omits it otherwise', () => {
    const withProj = parseLogAnalyticsRows(
      [...COLS, 'OrganizationId', 'ProjectCodeHash'],
      [['sid-1', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r', 'org-x', 'h-repo-a']],
    )
    expect(withProj[0]!.projectCodeHash).toBe('h-repo-a')

    expect(parseLogAnalyticsRows(COLS, [['s', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r']])[0]!.projectCodeHash)
      .toBeUndefined()
    expect(parseLogAnalyticsRows([...COLS, 'ProjectCodeHash'],
      [['s', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r', '']])[0]!.projectCodeHash)
      .toBeUndefined()
  })
})

describe('parseLogAnalyticsRows — ingest bounds (S10)', () => {
  const BASE_TS = '2026-06-01T00:00:00Z'
  const VALID_SESSION_ID = '11111111-1111-4111-8111-111111111111'
  const VALID_MODEL = 'claude-opus-4-8'
  const VALID_HASH = 'a'.repeat(64)
  const VALID_RUN_ID = 'req_01AbCdEfGhIjKlMnOpQrStUvWx'
  const FULL_COLS = [...COLS, 'OrganizationId', 'ProjectCodeHash', 'ClaudeSessionId']

  it('passes normal UUID/model/hash/run-id values byte-identically (regression pin — catches a too-strict charset)', () => {
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(
      FULL_COLS,
      [['sid-1', VALID_MODEL, 'input', 100, BASE_TS, VALID_RUN_ID, 'org-1', VALID_HASH, VALID_SESSION_ID]],
      counters,
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      model: VALID_MODEL,
      sourceRunId: VALID_RUN_ID,
      projectCodeHash: VALID_HASH,
      claudeSessionId: VALID_SESSION_ID,
    })
    expect(counters).toEqual(emptyParseCounters())
  })

  it('rejects an over-length claudeSessionId: drops ONLY the field, keeps the row, counts it', () => {
    const oversized = 'a'.repeat(129)
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(
      FULL_COLS,
      [['sid-1', VALID_MODEL, 'input', 100, BASE_TS, VALID_RUN_ID, 'org-1', VALID_HASH, oversized]],
      counters,
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.claudeSessionId).toBeUndefined()
    expect(out[0]!.tokens).toBe(100)
    expect(counters.rejectedClaudeSessionId).toBe(1)
  })

  it('rejects a claudeSessionId carrying an unsafe character (charset, not just length)', () => {
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(
      FULL_COLS,
      [['sid-1', VALID_MODEL, 'input', 100, BASE_TS, VALID_RUN_ID, 'org-1', VALID_HASH, `id' OR 1=1`]],
      counters,
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.claudeSessionId).toBeUndefined()
    expect(counters.rejectedClaudeSessionId).toBe(1)
  })

  it('rejects an over-length sourceRunId: drops ONLY the field, keeps the row, counts it', () => {
    const oversized = 'r'.repeat(129)
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(COLS, [['sid-1', VALID_MODEL, 'input', 100, BASE_TS, oversized]], counters)
    expect(out).toHaveLength(1)
    expect(out[0]!.sourceRunId).toBeUndefined()
    expect(counters.rejectedSourceRunId).toBe(1)
  })

  it('rejects an over-length projectCodeHash: drops ONLY the field, keeps the row, counts it', () => {
    const oversized = 'h'.repeat(129)
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(
      [...COLS, 'ProjectCodeHash'],
      [['sid-1', VALID_MODEL, 'input', 100, BASE_TS, VALID_RUN_ID, oversized]],
      counters,
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.projectCodeHash).toBeUndefined()
    expect(counters.rejectedProjectCodeHash).toBe(1)
  })

  it('rejects an over-length model: SKIPS THE WHOLE ROW (model is required, unlike the optional fields above) and counts it; a rejected record does not abort the row batch', () => {
    const oversized = 'm'.repeat(257)
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(
      COLS,
      [
        ['sid-1', oversized, 'input', 100, BASE_TS, VALID_RUN_ID], // rejected
        ['sid-1', VALID_MODEL, 'output', 50, BASE_TS, VALID_RUN_ID], // sibling row in the SAME batch — must survive
      ],
      counters,
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.model).toBe(VALID_MODEL)
    expect(counters.rejectedModel).toBe(1)
  })

  it('rejects a model carrying a control character (charset, not just length)', () => {
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(
      COLS,
      [['sid-1', 'bad\x00model', 'input', 100, BASE_TS, VALID_RUN_ID]],
      counters,
    )
    expect(out).toHaveLength(0)
    expect(counters.rejectedModel).toBe(1)
  })

  it('does NOT constrain vendor SHAPE — unicode/punctuation in model or hash still passes (only length + control chars are bounded)', () => {
    const counters = emptyParseCounters()
    const unicodeModel = 'claude-企業-4.8 (preview)'
    const out = parseLogAnalyticsRows(COLS, [['sid-1', unicodeModel, 'input', 100, BASE_TS, VALID_RUN_ID]], counters)
    expect(out[0]!.model).toBe(unicodeModel)
    expect(counters.rejectedModel).toBe(0)
  })
})

const SIG_COLS = ['_ts', '_req', 'tool_count', 'mcp_count', 'ctx_pct', 'turn_count']

describe('parseSignalRows', () => {
  it('fans a chat-signal row out to one record per present signal (tool_count + ctx_pct)', () => {
    const ts = new Date('2026-06-01T00:00:00Z')
    const out = parseSignalRows(SIG_COLS, [[ts, 'span-chat', 38, null, 12, null]])
    expect(out).toHaveLength(2)
    expect(out).toContainEqual({ signalName: 'tool_count', value: 38, tsEvent: ts.toISOString(), sourceRunId: 'span-chat' })
    expect(out).toContainEqual({ signalName: 'ctx_pct', value: 12, tsEvent: ts.toISOString(), sourceRunId: 'span-chat' })
  })

  it('fans an invoke_agent-signal row out to mcp_count + turn_count', () => {
    const out = parseSignalRows(SIG_COLS, [['2026-06-01T00:00:00Z', 'span-inv', null, 4, null, 7]])
    expect(out.map((r) => r.signalName).sort()).toEqual(['mcp_count', 'turn_count'])
    expect(out.find((r) => r.signalName === 'turn_count')!.value).toBe(7)
  })

  it('is column-order independent (keyed by name) and tolerates string values', () => {
    const reordered = ['turn_count', '_req', 'ctx_pct', '_ts', 'tool_count', 'mcp_count']
    const out = parseSignalRows(reordered, [['9', 'r', '85', '2026-06-01T00:00:00Z', '20', '']])
    expect(out.map((r) => r.signalName).sort()).toEqual(['ctx_pct', 'tool_count', 'turn_count'])
    expect(out.find((r) => r.signalName === 'ctx_pct')!.value).toBe(85)
  })

  it('skips null/empty/NaN/negative signal values (a chat span has no mcp_count)', () => {
    const out = parseSignalRows(SIG_COLS, [['2026-06-01T00:00:00Z', 'r', 'NaN', -3, '', 5]])
    expect(out).toEqual([{ signalName: 'turn_count', value: 5, tsEvent: '2026-06-01T00:00:00Z', sourceRunId: 'r' }])
  })

  it('ING-9: skips + counts rows with no parseable timestamp (never fabricates)', () => {
    const rows = [
      [null, 'r', 38, null, null, null], // null ts → skip
      ['not-a-date', 'r', 38, null, null, null], // unparseable → skip
      ['2026-06-01T00:00:00Z', 'r', 38, null, null, null], // keep
    ]
    const counters = { skippedNoTimestamp: 0 }
    const out = parseSignalRows(SIG_COLS, rows, counters)
    expect(out).toHaveLength(1)
    expect(counters.skippedNoTimestamp).toBe(2)
    expect(parseSignalRows(SIG_COLS, rows, { skippedNoTimestamp: 0 })).toEqual(out)
  })

  it('omits sourceRunId when _req is absent/empty', () => {
    const out = parseSignalRows(['_ts', 'tool_count'], [['2026-06-01T00:00:00Z', 30]])
    expect(out[0]!.sourceRunId).toBeUndefined()
  })
})

describe('parseSignalRows — ingest bounds (S10, sibling of parseLogAnalyticsRows)', () => {
  const ts = new Date('2026-06-01T00:00:00Z')

  it('passes a normal run-id byte-identically (regression pin)', () => {
    const counters = emptyParseCounters()
    const out = parseSignalRows(SIG_COLS, [[ts, 'req_ok-1', 38, null, null, null]], counters)
    expect(out[0]!.sourceRunId).toBe('req_ok-1')
    expect(counters.rejectedSourceRunId).toBe(0)
  })

  it('rejects an over-length sourceRunId: drops ONLY the field, keeps the signal rows, counts it', () => {
    const oversized = 'r'.repeat(129)
    const counters = emptyParseCounters()
    const out = parseSignalRows(SIG_COLS, [[ts, oversized, 38, null, 12, null]], counters)
    expect(out).toHaveLength(2)
    expect(out.every((r) => r.sourceRunId === undefined)).toBe(true)
    expect(counters.rejectedSourceRunId).toBe(1)
  })

  it('rejects a sourceRunId carrying an unsafe character (charset, not just length)', () => {
    const counters = emptyParseCounters()
    const out = parseSignalRows(SIG_COLS, [[ts, `r' OR 1=1`, 38, null, null, null]], counters)
    expect(out[0]!.sourceRunId).toBeUndefined()
    expect(counters.rejectedSourceRunId).toBe(1)
  })
})

const IDENT_COLS = ['TokenType', 'Tokens', 'Model', 'TsEvent', 'UserEmail', 'OrganizationId']

describe('parseLogAnalyticsRows — emitting identity (mig 0119)', () => {
  const row = (email: unknown, org: unknown = null) => [
    ['output', 100, 'm', '2026-07-01T00:00:00Z', email, org],
  ]

  it('canonicalises user.email at STORAGE — trim + lowercase, once, so no consumer has to', () => {
    const out = parseLogAnalyticsRows(IDENT_COLS, row('  DEV@example.com  '))
    expect(out[0]!.emittingEmail).toBe('dev@example.com')
  })

  it('treats an absent or all-whitespace address as ABSENT, never as an address that failed to match', () => {
    expect(parseLogAnalyticsRows(IDENT_COLS, row(null))[0]!.emittingEmail).toBeUndefined()
    expect(parseLogAnalyticsRows(IDENT_COLS, row(''))[0]!.emittingEmail).toBeUndefined()
    expect(parseLogAnalyticsRows(IDENT_COLS, row('   '))[0]!.emittingEmail).toBeUndefined()
  })

  it('rejects an over-length address: drops ONLY the field, KEEPS the row, counts it', () => {
    const counters = emptyParseCounters()
    const oversized = `${'a'.repeat(310)}@example.com`
    const out = parseLogAnalyticsRows(IDENT_COLS, row(oversized), counters)
    expect(out).toHaveLength(1)
    expect(out[0]!.emittingEmail).toBeUndefined()
    expect(counters.rejectedEmittingEmail).toBe(1)
  })

  it('rejects an address carrying a control character (charset, not just length)', () => {
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(IDENT_COLS, row('dev\x01@example.com'), counters)
    expect(out).toHaveLength(1)
    expect(out[0]!.emittingEmail).toBeUndefined()
    expect(counters.rejectedEmittingEmail).toBe(1)
  })

  it('organization.id: the PERSISTED copy is bounded, the LANE operand stays raw', () => {
    const counters = emptyParseCounters()
    const ok = parseLogAnalyticsRows(IDENT_COLS, row(null, 'org-abc123'), counters)
    expect(ok[0]!.organizationId).toBe('org-abc123')
    expect(ok[0]!.emittingOrgId).toBe('org-abc123')
    expect(counters.rejectedOrganizationId).toBe(0)

    const oversized = 'o'.repeat(129)
    const bad = parseLogAnalyticsRows(IDENT_COLS, row(null, oversized), counters)
    expect(bad).toHaveLength(1)
    expect(bad[0]!.organizationId).toBe(oversized)
    expect(bad[0]!.emittingOrgId).toBeUndefined()
    expect(counters.rejectedOrganizationId).toBe(1)

    const ctrl = parseLogAnalyticsRows(IDENT_COLS, row(null, 'org-\x01abc'), counters)
    expect(ctrl[0]!.organizationId).toBe('org-\x01abc')
    expect(ctrl[0]!.emittingOrgId).toBeUndefined()
    expect(counters.rejectedOrganizationId).toBe(2)
  })
})

describe('the one-hour share of a cache write', () => {
  it('lands on the cache-write record only, and never exceeds it', () => {
    const cols = ['TokenscopeSessionId', 'Model', 'TokenType', 'Tokens', 'TsEvent', 'CacheWrite1h']
    const row = (type: string, tokens: number) => ['9a1e0000-0000-4000-8000-000000000001', 'claude-opus-4-8', type, tokens, '2026-12-25T02:00:00Z', 60]
    const out = parseLogAnalyticsRows(cols, [row('input', 100), row('cache-write', 100), row('cache-write', 40)])
    expect(out.map((r) => r.cacheWrite1hTokens)).toEqual([undefined, 60, 40])
  })
})

describe('buildSessionUsageKql — the intermediate projection carries every alias', () => {
  const SID = '00000000-0000-4000-8000-000000000001'

  it('forwards every `_alias` the final projection consumes through the intermediate one', () => {
    const kql = buildSessionUsageKql(SID)
    const start = kql.indexOf('| project ')
    const end = kql.indexOf('| mv-expand')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const intermediate = kql.slice(start, end)
    const finalProject = kql.slice(kql.lastIndexOf('| project '))

    const aliases = Object.values(KQL_PROJECTED_COLUMNS).filter((e) => e.startsWith('_'))
    expect(aliases.length).toBeGreaterThan(10)
    for (const alias of aliases) {
      expect(finalProject, `${alias} must be consumed by the final projection`).toContain(alias)
      expect(intermediate, `${alias} must survive the intermediate projection`).toContain(alias)
    }
  })

  it('reads the emitting account from Attributes[user.email]', () => {
    expect(buildSessionUsageKql(SID)).toContain("_uemail = tostring(Attributes['user.email'])")
  })
  it('reads the folder default activity from ResourceAttributes[tokenscope.activity] in both builders (#475)', () => {
    expect(KQL_PROJECTED_COLUMNS.Activity).toBe('_act')
    for (const kql of [buildSessionUsageKql(SID), buildSessionUsageKqlGenAI(SID)]) {
      expect(kql).toContain("_act = tostring(ResourceAttributes['tokenscope.activity'])")
      expect(kql).toContain('Activity = _act')
    }
  })
})

describe('parseLogAnalyticsRows — tokenscope.activity (#475)', () => {
  const ACT_COLS = [...COLS, 'Activity']
  const row = (act: unknown) => [['sid-1', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r', act]]

  it('surfaces a plain label, trimmed', () => {
    expect(parseLogAnalyticsRows(ACT_COLS, row('  Code review '))[0]!.activity).toBe('Code review')
  })

  it('decodes a percent-encoded value (OTEL_RESOURCE_ATTRIBUTES encoding)', () => {
    expect(parseLogAnalyticsRows(ACT_COLS, row('code%20review'))[0]!.activity).toBe('code review')
    expect(parseLogAnalyticsRows(ACT_COLS, row('R%C3%A9sum%C3%A9'))[0]!.activity).toBe('Résumé')
    expect(parseLogAnalyticsRows(ACT_COLS, row('100%'))[0]!.activity).toBe('100%')
  })

  it('treats absent, empty or blank as absent, not as a reject', () => {
    const counters = emptyParseCounters()
    expect(parseLogAnalyticsRows(COLS, [['s', 'm', 'input', 100, '2026-06-01T00:00:00Z', 'r']], counters)[0]!.activity).toBeUndefined()
    expect(parseLogAnalyticsRows(ACT_COLS, row(''), counters)[0]!.activity).toBeUndefined()
    expect(parseLogAnalyticsRows(ACT_COLS, row(null), counters)[0]!.activity).toBeUndefined()
    expect(parseLogAnalyticsRows(ACT_COLS, row('   '), counters)[0]!.activity).toBeUndefined()
    expect(counters.rejectedActivity).toBe(0)
  })

  it('rejects over-length, control characters (raw or encoded) and bad encoding: drops ONLY the field, counts it', () => {
    const counters = emptyParseCounters()
    const bad = [
      'a'.repeat(65), // > ACTIVITY_LABEL_MAX (64)
      '%61'.repeat(65), // decodes past the bound
      'x'.repeat(64 * 12 + 1), // too long to be worth decoding
      'code\nreview',
      'code%0Areview', // an encoded newline is still a newline
      'code\u009breview', // C1 (CSI) as well as C0
      '%E0%A4%A', // malformed percent-encoding
    ]
    for (const v of bad) {
      const out = parseLogAnalyticsRows(ACT_COLS, row(v), counters)
      expect(out, JSON.stringify(v)).toHaveLength(1)
      expect(out[0]!.activity, JSON.stringify(v)).toBeUndefined()
    }
    expect(counters.rejectedActivity).toBe(bad.length)
    expect(parseLogAnalyticsRows(ACT_COLS, row('\u{1F600}'.repeat(64)))[0]!.activity).toBe('\u{1F600}'.repeat(64))
  })
})

describe('one device\'s impossible values', () => {
  const at = '2026-06-01T00:00:00Z'
  const cols = [...COLS, 'QuerySource', 'NanoAiu', 'LawCostUsd']
  const line = (tokens: unknown, qsrc: unknown = null, nano: unknown = null, cost: unknown = null) => ['s', 'm', 'input', tokens, at, 'r', qsrc, nano, cost]

  it('a token count past the limit drops that line only, and is counted', () => {
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(cols, [line(10), line(9e18), line(1e12), line(20)], counters)
    expect(out.map((r) => r.tokens)).toEqual([10, 1e12, 20])
    expect(counters.rejectedAmount).toBe(1)
  })

  it('a query source too long or with control characters, a cost or a credit amount past the limit: only the field is dropped', () => {
    const counters = emptyParseCounters()
    const out = parseLogAnalyticsRows(cols, [line(1, 'q'.repeat(257)), line(1, 'a\u0000b'), line(1, 'main', 1e18, 1e9), line(1, 'agent:reviewer', 5e9, 2)], counters)
    expect(out.map((r) => [r.querySource, r.nanoAiu, r.lawCostUsd])).toEqual([
      [undefined, undefined, undefined],
      [undefined, undefined, undefined],
      ['main', undefined, undefined],
      ['agent:reviewer', 5e9, 2],
    ])
    expect(counters).toMatchObject({ rejectedQuerySource: 2, rejectedAmount: 2 })
  })
})
