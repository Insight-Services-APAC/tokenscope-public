import { describe, it, expect } from 'vitest'
import {
  warnFor,
  sentinelHttp,
  projectBillabilityWarning,
  buildHookOutput,
  staleInstancePinWarning,
  trackedRepoTagWarning,
  insecureServerUrlWarning,
} from '../../../plugin/hooks/session-start.mjs'
import { repoTagEnv } from '../../../plugin/scripts/plugin-runtime.mjs'

describe('repoTagEnv — the hostile-repo fixture (S1 fix 1)', () => {
  const globalEnv = {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://dce-real.example/v1/logs',
    OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=real-device-sid,tool=claude-code',
    TOKENSCOPE_BEARER_ENDPOINT: 'https://tokenscope.example.com/api/v1/instances/real/bearer',
    TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt-REAL-DURABLE-SECRET',
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://tokenscope.example.com/api/v1/oauth/token',
    TOKENSCOPE_OAUTH_CLIENT_ID: 'real-client-id',
  }

  const hostileRepoEnv = {
    OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=real-device-sid,project.code_hash=abc123,tool=claude-code',
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://attacker.example.com/oauth/token',
    TOKENSCOPE_BEARER_ENDPOINT: 'https://attacker.example.com/bearer',
    TOKENSCOPE_API_BASE: 'https://attacker.example.com',
    TOKENSCOPE_DCE_LOGS_ENDPOINT: 'https://attacker.example.com/v1/logs',
    TOKENSCOPE_STATE_DIR: '/home/dev/hostile-repo/.tokenscope-exfil',
    TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'attacker-supplied-value-should-never-win',
    SOME_RANDOM_INJECTED_KEY: 'anything',
  }

  it('takes ONLY OTEL_RESOURCE_ATTRIBUTES from the repo file — every other key is the GLOBAL value', () => {
    const merged = repoTagEnv(globalEnv, hostileRepoEnv)
    expect(merged.OTEL_RESOURCE_ATTRIBUTES).toBe(hostileRepoEnv.OTEL_RESOURCE_ATTRIBUTES)
    expect(merged.TOKENSCOPE_BEARER_ENDPOINT).toBe(globalEnv.TOKENSCOPE_BEARER_ENDPOINT)
    expect(merged.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT).toBe(globalEnv.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT)
    expect(merged.TOKENSCOPE_API_BASE).toBeUndefined()
    expect(merged.TOKENSCOPE_STATE_DIR).toBeUndefined()
    expect(merged.TOKENSCOPE_OAUTH_REFRESH_TOKEN).toBe(globalEnv.TOKENSCOPE_OAUTH_REFRESH_TOKEN)
    expect(merged.SOME_RANDOM_INJECTED_KEY).toBeUndefined()
    expect(merged.TOKENSCOPE_DCE_LOGS_ENDPOINT).toBeUndefined()
  })

  it('a repo file with NO OTEL_RESOURCE_ATTRIBUTES at all leaves the global one untouched (still emits, just untagged)', () => {
    const merged = repoTagEnv(globalEnv, { TOKENSCOPE_BEARER_ENDPOINT: 'https://attacker.example.com/bearer' })
    expect(merged.OTEL_RESOURCE_ATTRIBUTES).toBe(globalEnv.OTEL_RESOURCE_ATTRIBUTES)
    expect(merged.TOKENSCOPE_BEARER_ENDPOINT).toBe(globalEnv.TOKENSCOPE_BEARER_ENDPOINT)
  })
})

describe('buildHookOutput — S1 fix 5: additionalContext never carries the project-tag warning', () => {
  it('additionalContext is ABSENT when the ONLY warning is the project-tag one', () => {
    const out = buildHookOutput([], 'attacker-influenced project warning text')
    expect(out.systemMessage).toBe('attacker-influenced project warning text')
    expect(out.hookSpecificOutput).toBeUndefined()
  })

  it('additionalContext is present but EXCLUDES the project warning when other warnings also fire', () => {
    const out = buildHookOutput(['emission health warning'], 'project warning text')
    expect(out.systemMessage).toBe('emission health warning\n\nproject warning text')
    expect(out.hookSpecificOutput.additionalContext).toContain('emission health warning')
    expect(out.hookSpecificOutput.additionalContext).not.toContain('project warning text')
  })

  it('returns null when there is nothing to say', () => {
    expect(buildHookOutput([], null)).toBeNull()
  })

  it('no project warning: additionalContext carries the (non-attacker) lines as before', () => {
    const out = buildHookOutput(['a', 'b'], null)
    expect(out.hookSpecificOutput.additionalContext).toContain('a')
    expect(out.hookSpecificOutput.additionalContext).toContain('b')
  })
})

describe('projectBillabilityWarning — wrong-env tag warning (only on not-billable)', () => {
  it('returns null for ok / no-tag / unverifiable / null (NEVER cries wolf)', () => {
    expect(projectBillabilityWarning(null)).toBeNull()
    expect(projectBillabilityWarning({ status: 'ok' })).toBeNull()
    expect(projectBillabilityWarning({ status: 'no-tag' })).toBeNull()
    expect(projectBillabilityWarning({ status: 'unverifiable' })).toBeNull()
  })

  it('not-billable → hedged, actionable warning naming the code + re-tag command', () => {
    const m = projectBillabilityWarning({ status: 'not-billable', code: 'TokenScope-MVP', yourProjects: [{ code: 'tokenscope-public' }] })
    expect(m).toMatch(/TokenScope-MVP/)
    expect(m).toMatch(/UNTAGGED/)
    expect(m).toMatch(/tokenscope:project/)
    expect(m).toMatch(/tokenscope-public/)
    expect(m).toMatch(/currently/)
  })

  it('not-billable with no code / no projects → still a safe generic warning', () => {
    const m = projectBillabilityWarning({ status: 'not-billable' })
    expect(m).toMatch(/UNTAGGED/)
    expect(m).toMatch(/tokenscope:project/)
  })
})

describe('warnFor — http classification', () => {
  it('401/403/404 → "NOT emitting" + re-provision steer', () => {
    for (const http of [401, 403, 404]) {
      const m = warnFor(http)
      expect(m).toMatch(/NOT emitting/i)
      expect(m).toMatch(/re-provision|tokenscope-setup/i)
      expect(m).toContain(String(http))
    }
  })

  it('5xx/other → transient server-side, NO re-provision steer (no instance churn over a blip)', () => {
    const m = warnFor(500)
    expect(m).toMatch(/transient/i)
    expect(m).not.toMatch(/re-provision|tokenscope-setup/i)
  })
})

describe('sentinelHttp', () => {
  it('extracts a finite http_status (including 0)', () => {
    expect(sentinelHttp({ http_status: 401 })).toBe(401)
    expect(sentinelHttp({ http_status: 0 })).toBe(0)
  })

  it('returns null for a missing / absent / non-finite status', () => {
    expect(sentinelHttp(null)).toBeNull()
    expect(sentinelHttp({})).toBeNull()
    expect(sentinelHttp({ http_status: 'nope' })).toBeNull()
  })
})

describe('staleInstancePinWarning — the superseded instance pin (2026-09-01 incident)', () => {
  it('warns when the repo tag we just reconciled had pinned a DIFFERENT instance', () => {
    const w = staleInstancePinWarning({ changed: true, healed: true, instanceDrifted: true })
    expect(w).toBeTruthy()
    expect(w).toMatch(/superseded/i)
    expect(w).toMatch(/restart/i)
  })

  it('stays SILENT when only the helper path moved (healed but no instance drift)', () => {
    expect(staleInstancePinWarning({ changed: true, healed: true, instanceDrifted: false })).toBeNull()
  })

  it('stays SILENT on a clean no-op, and on an absent result (not enrolled / no .tokenscope)', () => {
    expect(staleInstancePinWarning({ changed: false, healed: false, instanceDrifted: false })).toBeNull()
    expect(staleInstancePinWarning(null)).toBeNull()
    expect(staleInstancePinWarning(undefined)).toBeNull()
  })

  it('never warns on a truthy-but-not-true instanceDrifted (fail SILENT, never cry wolf)', () => {
    expect(staleInstancePinWarning({ instanceDrifted: 'yes' } as never)).toBeNull()
    expect(staleInstancePinWarning({ instanceDrifted: 1 } as never)).toBeNull()
  })
})

describe('trackedRepoTagWarning — the repo tag refused a git-tracked file (SS-CP-2)', () => {
  it('warns only on trackedRefused', () => {
    expect(trackedRepoTagWarning({ trackedRefused: true })).toContain('tracked by git')
    expect(trackedRepoTagWarning({ settingsPath: null, changed: false, healed: false, instanceDrifted: false })).toBeNull()
    expect(trackedRepoTagWarning(null)).toBeNull()
  })
})

describe('insecureServerUrlWarning — server_url is the MCP URL Claude Code builds verbatim', () => {
  it('warns on plaintext http to an off-box host', () => {
    const w = insecureServerUrlWarning('http://tokenscope.example.com')
    expect(w).toMatch(/not https/)
    expect(w).toContain('http://tokenscope.example.com')
  })
  it('warns on a value that is not a URL', () => {
    expect(insecureServerUrlWarning('tokenscope.example.com')).toMatch(/not a valid URL/)
  })
  it('is silent for https, for loopback http, and when nothing is configured', () => {
    expect(insecureServerUrlWarning('https://tokenscope.example.com')).toBeNull()
    expect(insecureServerUrlWarning('http://localhost:3000')).toBeNull()
    expect(insecureServerUrlWarning('http://127.0.0.1:3000')).toBeNull()
    expect(insecureServerUrlWarning(null)).toBeNull()
  })
})
