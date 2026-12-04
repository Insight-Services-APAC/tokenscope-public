const ACRONYMS: Record<string, string> = {
  oauth: 'OAuth',
  pii: 'PII',
  jit: 'JIT',
  gc: 'GC',
  upn: 'UPN',
  mcp: 'MCP',
  oid: 'OID',
  ui: 'UI',
  api: 'API',
  otel: 'OTel',
  ai: 'AI',
  cou: 'Business Unit',
}

export function auditEventLabel(code: string): string {
  const words = code.split(/[-_.:\s]+/).filter(Boolean)
  if (words.length === 0) return code
  return words
    .map((w, i) => {
      const lower = w.toLowerCase()
      if (ACRONYMS[lower]) return ACRONYMS[lower]
      return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower
    })
    .join(' ')
}
