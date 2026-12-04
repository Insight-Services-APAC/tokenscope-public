// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/otlp-logs.mjs. Re-generate with: npm run sync:copilot-plugin


function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value)
  if (v < 0n) throw new Error('encodeVarint: negative value')
  const bytes = []
  do {
    let byte = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) byte |= 0x80
    bytes.push(byte)
  } while (v > 0n)
  return Buffer.from(bytes)
}

function tag(fieldNumber, wireType) {
  return encodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType))
}

function lenDelim(fieldNumber, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  return Buffer.concat([tag(fieldNumber, 2), encodeVarint(buf.length), buf])
}

function varintField(fieldNumber, value) {
  return Buffer.concat([tag(fieldNumber, 0), encodeVarint(value)])
}

function fixed64Field(fieldNumber, writeInto) {
  const b = Buffer.alloc(8)
  writeInto(b)
  return Buffer.concat([tag(fieldNumber, 1), b])
}

function encodeAnyValue(value) {
  if (value == null || typeof value !== 'object') {
    throw new Error('encodeAnyValue: expected an AnyValue object')
  }
  if (typeof value.stringValue === 'string') {
    return lenDelim(1, Buffer.from(value.stringValue, 'utf8'))
  }
  if (typeof value.boolValue === 'boolean') {
    return varintField(2, value.boolValue ? 1 : 0)
  }
  if (value.intValue !== undefined && value.intValue !== null) {
    return varintField(3, BigInt(value.intValue))
  }
  if (value.doubleValue !== undefined && value.doubleValue !== null) {
    return fixed64Field(4, (b) => b.writeDoubleLE(Number(value.doubleValue), 0))
  }
  throw new Error(`encodeAnyValue: unsupported AnyValue ${JSON.stringify(value)}`)
}

function encodeKeyValue(kv) {
  return Buffer.concat([
    lenDelim(1, Buffer.from(String(kv.key), 'utf8')),
    lenDelim(2, encodeAnyValue(kv.value)),
  ])
}

function encodeLogRecord(lr) {
  const parts = []
  parts.push(fixed64Field(1, (b) => b.writeBigUInt64LE(BigInt(lr.timeUnixNano), 0)))
  if (lr.severityNumber != null) parts.push(varintField(2, lr.severityNumber))
  if (lr.severityText) parts.push(lenDelim(3, Buffer.from(lr.severityText, 'utf8')))
  if (lr.body != null) parts.push(lenDelim(5, encodeAnyValue(lr.body)))
  for (const attr of lr.attributes ?? []) parts.push(lenDelim(6, encodeKeyValue(attr)))
  if (lr.observedTimeUnixNano != null) {
    parts.push(fixed64Field(11, (b) => b.writeBigUInt64LE(BigInt(lr.observedTimeUnixNano), 0)))
  }
  return Buffer.concat(parts)
}

function encodeScopeLogs(sl) {
  const parts = []
  if (sl.scope && typeof sl.scope.name === 'string' && sl.scope.name) {
    parts.push(lenDelim(1, lenDelim(1, Buffer.from(sl.scope.name, 'utf8'))))
  }
  for (const lr of sl.logRecords ?? []) parts.push(lenDelim(2, encodeLogRecord(lr)))
  return Buffer.concat(parts)
}

function encodeResource(resource) {
  const parts = []
  for (const attr of resource.attributes ?? []) parts.push(lenDelim(1, encodeKeyValue(attr)))
  return Buffer.concat(parts)
}

function encodeResourceLogs(rl) {
  const parts = []
  if (rl.resource) parts.push(lenDelim(1, encodeResource(rl.resource)))
  for (const sl of rl.scopeLogs ?? []) parts.push(lenDelim(2, encodeScopeLogs(sl)))
  return Buffer.concat(parts)
}

export function encodeExportLogsServiceRequest(payload) {
  const parts = []
  for (const rl of payload.resourceLogs ?? []) parts.push(lenDelim(1, encodeResourceLogs(rl)))
  return Buffer.concat(parts)
}


export function KV(k, v, t = 'stringValue') {
  return { key: k, value: { [t]: v } }
}

function resolveAttr(attrs, key) {
  if (!attrs) return undefined
  if (Array.isArray(attrs)) {
    const kv = attrs.find((a) => a && typeof a === 'object' && a.key === key)
    if (!kv) return undefined
    const v = kv.value
    if (v == null) return undefined
    if (v.stringValue !== undefined) return v.stringValue
    if (v.intValue !== undefined) return v.intValue
    if (v.doubleValue !== undefined) return v.doubleValue
    return undefined
  }
  return attrs[key]
}


const MAX_INT_DIGITS = 40
const MAX_TS_CHARS = 64

export function safeIntString(v) {
  if (v == null) return '0'
  if (typeof v === 'string') {
    if (v.length > MAX_INT_DIGITS + 2) return '0'
    const t = v.trim()
    if (/^\d+$/.test(t)) return String(BigInt(t))
  }
  const n = Math.round(Number(v))
  return Number.isFinite(n) && n >= 0 ? String(BigInt(n)) : '0'
}

export function safeNonNegNumber(v) {
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function resolveTokenCount(attrs, ...keys) {
  for (const k of keys) {
    const v = resolveAttr(attrs, k)
    if (v != null) return safeIntString(v)
  }
  return '0'
}

function getOperationName(span) {
  const attrs = span.attributes
  const fromAttr = resolveAttr(attrs, 'gen_ai.operation.name')
  if (fromAttr) return String(fromAttr)
  const name = span.name ?? ''
  return name.split(' ')[0] ?? ''
}

const MAX_UINT64 = 18446744073709551615n

export function resolveTimeUnixNano(ts) {
  const nowNano = () => String(BigInt(Date.now()) * 1000000n)
  const fixed64OrNow = (v) => (v > 0n && v <= MAX_UINT64 ? String(v) : nowNano())
  if (ts == null) return nowNano()

  if (typeof ts === 'string') {
    if (ts.length > MAX_TS_CHARS) return nowNano()
    const s = ts.trim()
    const ms = Date.parse(s)
    if (!Number.isNaN(ms) && ms >= 0) return fixed64OrNow(BigInt(ms) * 1000000n)
    if (/^\d+$/.test(s) && s.length <= MAX_INT_DIGITS) {
      return fixed64OrNow(BigInt(s))
    }
    return nowNano()
  }

  if (Array.isArray(ts) && ts.length === 2) {
    const sec = Number(ts[0])
    const nsec = Number(ts[1])
    if (Number.isFinite(sec) && sec >= 0 && Number.isFinite(nsec) && nsec >= 0) {
      return fixed64OrNow(BigInt(Math.round(sec)) * 1000000000n + BigInt(Math.round(nsec)))
    }
    return nowNano()
  }

  if (typeof ts === 'number' && Number.isFinite(ts) && ts >= 0) {
    return fixed64OrNow(BigInt(Math.round(ts)) * 1000000n)
  }

  return nowNano()
}

export function transcodeChatSpans(spans, opts = {}) {
  const { instanceId } = opts
  if (!instanceId) throw new Error('transcodeChatSpans: instanceId is required')

  const logRecords = []

  for (const span of spans) {
    const opName = getOperationName(span)
    // why(provider): invoke_agent carries the same token totals as chat, so counting both double-counts.
    if (opName !== 'chat') continue

    const attrs = span.attributes
    const model = String(
      resolveAttr(attrs, 'gen_ai.request.model') ??
        resolveAttr(attrs, 'gen_ai.response.model') ??
        'unknown',
    )
    const sessionId = String(resolveAttr(attrs, 'gen_ai.conversation.id') ?? '')
    const spanId = String(span.spanId ?? '')

    const inputTokens = resolveTokenCount(attrs, 'gen_ai.usage.input_tokens')
    const outputTokens = resolveTokenCount(attrs, 'gen_ai.usage.output_tokens')
    const cacheCreationTokens = resolveTokenCount(
      attrs,
      'gen_ai.usage.cache_creation_input_tokens',
      'gen_ai.usage.cache_creation.input_tokens',
    )
    const cacheReadTokens = resolveTokenCount(
      attrs,
      'gen_ai.usage.cache_read_input_tokens',
      'gen_ai.usage.cache_read.input_tokens',
    )

    const nanoAiu = safeNonNegNumber(resolveAttr(attrs, 'github.copilot.nano_aiu'))

    // why(provider): github.copilot.initiator 'user' is the interactive lane, anything else is aux ('auto'); absent defaults to 'main'.
    const initiator = resolveAttr(attrs, 'github.copilot.initiator')
    const querySource = initiator == null || String(initiator) === 'user' ? 'main' : 'auto'

    const endTime = span.endTime ?? span.endTimeUnixNano
    const startTime = span.startTime ?? span.startTimeUnixNano
    const timeNano = resolveTimeUnixNano(endTime ?? startTime ?? null)

    const logAttrs = [
      KV('event.name', 'api_request'),
      KV('request_id', spanId),
      KV('model', model),
      KV('session.id', sessionId),
      KV('input_tokens', inputTokens, 'intValue'),
      KV('output_tokens', outputTokens, 'intValue'),
      KV('cache_creation_tokens', cacheCreationTokens, 'intValue'),
      KV('cache_read_tokens', cacheReadTokens, 'intValue'),
      KV('query_source', querySource),
    ]

    if (nanoAiu != null) {
      logAttrs.push(KV('github.copilot.nano_aiu', String(nanoAiu), 'doubleValue'))
    }

    logRecords.push({
      timeUnixNano: timeNano,
      observedTimeUnixNano: timeNano,
      severityNumber: 9,
      severityText: 'INFO',
      body: { stringValue: 'api_request' },
      attributes: logAttrs,
    })
  }

  return logRecords
}


const MAX_JSON_ATTR_BYTES = 64 * 1024

export function jsonArrayLength(v) {
  if (v == null) return null
  if (Array.isArray(v)) return v.length
  if (typeof v !== 'string') return null
  if (v.length > MAX_JSON_ATTR_BYTES) return null
  try {
    const parsed = JSON.parse(v)
    return Array.isArray(parsed) ? parsed.length : null
  } catch {
    return null
  }
}

function resolveEventAttr(span, eventName, key) {
  const events = span?.events
  if (!Array.isArray(events)) return undefined
  for (const ev of events) {
    if (ev?.name !== eventName) continue
    const v = resolveAttr(ev.attributes, key)
    if (v !== undefined) return v
  }
  return undefined
}

export function transcodeSignalSpans(spans, opts = {}) {
  const { instanceId } = opts
  if (!instanceId) throw new Error('transcodeSignalSpans: instanceId is required')

  const logRecords = []

  for (const span of spans) {
    const opName = getOperationName(span)
    const attrs = span.attributes
    const sigAttrs = []

    if (opName === 'chat') {
      const toolCount = jsonArrayLength(resolveAttr(attrs, 'gen_ai.tool.definitions'))
      if (toolCount != null) sigAttrs.push(KV('sig.tool_count', String(toolCount), 'intValue'))

      const used = safeNonNegNumber(
        resolveEventAttr(
          span,
          'github.copilot.session.usage_info',
          'github.copilot.current_tokens',
        ),
      )
      const limit = safeNonNegNumber(
        resolveEventAttr(span, 'github.copilot.session.usage_info', 'github.copilot.token_limit'),
      )
      if (used != null && limit != null && limit > 0) {
        const pct = Math.min(100, Math.round((used / limit) * 100))
        sigAttrs.push(KV('sig.ctx_pct', String(pct), 'intValue'))
      }
    } else if (opName === 'invoke_agent') {
      const mcpCount = jsonArrayLength(
        resolveAttr(attrs, 'github.copilot.context.mcp_server_names'),
      )
      if (mcpCount != null) sigAttrs.push(KV('sig.mcp_count', String(mcpCount), 'intValue'))

      const turnCount = safeNonNegNumber(resolveAttr(attrs, 'github.copilot.turn_count'))
      if (turnCount != null) {
        sigAttrs.push(KV('sig.turn_count', String(Math.round(turnCount)), 'intValue'))
      }
    } else {
      continue
    }

    if (sigAttrs.length === 0) continue

    const spanId = String(span.spanId ?? '')
    const sessionId = String(resolveAttr(attrs, 'gen_ai.conversation.id') ?? '')
    const endTime = span.endTime ?? span.endTimeUnixNano
    const startTime = span.startTime ?? span.startTimeUnixNano
    const timeNano = resolveTimeUnixNano(endTime ?? startTime ?? null)

    logRecords.push({
      timeUnixNano: timeNano,
      observedTimeUnixNano: timeNano,
      severityNumber: 9,
      severityText: 'INFO',
      body: { stringValue: 'usage_signal' },
      attributes: [
        KV('event.name', 'usage_signal'),
        KV('request_id', spanId),
        KV('session.id', sessionId),
        ...sigAttrs,
      ],
    })
  }

  return logRecords
}

// why(security): instanceId is passed separately from logRecords, so a free-text span attribute cannot replace it.
export function buildCopilotOtlpPayload(logRecords, instanceId, projectCodeHash, opts = {}) {
  const resourceAttrs = [KV('tokenscope.instance_id', instanceId), KV('tool', 'copilot-cli')]
  if (projectCodeHash) resourceAttrs.push(KV('project.code_hash', projectCodeHash))
  if (opts.activity) resourceAttrs.push(KV('tokenscope.activity', opts.activity))
  const githubOrg = opts.githubOrg
  if (githubOrg) {
    resourceAttrs.push(KV('github.org', githubOrg))
    resourceAttrs.push(KV('github.repository', githubOrg))
  }

  return {
    resourceLogs: [
      {
        resource: { attributes: resourceAttrs },
        scopeLogs: [
          {
            scope: { name: 'com.github.copilot' },
            logRecords,
          },
        ],
      },
    ],
  }
}
