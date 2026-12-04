import { describe, it, expect } from 'vitest'
import {
  CLIENT_PLATFORM_HEADER,
  CLIENT_SURFACE_HEADER,
  SETUP_MODE_HEADER,
  readSetupModeHeader,
  sanitizeClientVersion,
  readClientVersionHeaders,
  MAX_CLIENT_VERSION_LENGTH,
  PLUGIN_VERSION_HEADER,
  CLIENT_VERSION_HEADER,
} from '../../../server/utils/client-version'

describe('sanitizeClientVersion', () => {
  it('accepts the shapes our clients actually report', () => {
    expect(sanitizeClientVersion('0.1.27')).toBe('0.1.27')
    expect(sanitizeClientVersion('2.1.212')).toBe('2.1.212')
  })

  it('accepts pre-release and build suffixes rather than insisting on bare semver', () => {
    expect(sanitizeClientVersion('1.2.3-beta.4')).toBe('1.2.3-beta.4')
    expect(sanitizeClientVersion('1.2.3+build.77')).toBe('1.2.3+build.77')
    expect(sanitizeClientVersion('v2.1.212')).toBe('v2.1.212')
  })

  it('trims surrounding whitespace (headers routinely carry it)', () => {
    expect(sanitizeClientVersion('  0.1.27  ')).toBe('0.1.27')
  })

  it('returns null for absent / empty / non-string input', () => {
    expect(sanitizeClientVersion(undefined)).toBeNull()
    expect(sanitizeClientVersion(null)).toBeNull()
    expect(sanitizeClientVersion('')).toBeNull()
    expect(sanitizeClientVersion('   ')).toBeNull()
    expect(sanitizeClientVersion(127)).toBeNull()
  })

  it('REJECTS rather than truncates an over-long value', () => {
    const long = '1'.repeat(MAX_CLIENT_VERSION_LENGTH + 1)
    expect(sanitizeClientVersion(long)).toBeNull()
    expect(sanitizeClientVersion('1'.repeat(MAX_CLIENT_VERSION_LENGTH))).toBe('1'.repeat(MAX_CLIENT_VERSION_LENGTH))
  })

  it('rejects anything that could render as something other than a version', () => {
    for (const bad of [
      '<script>alert(1)</script>',
      "0.1.27'; DROP TABLE instance_attestation--",
      '0.1.27\nX-Injected: yes',
      '0.1.27 (dev build)', // whitespace inside
      '0.1.27\u0000', // a raw NUL, written escaped so this source file stays text
      '0.1 27', // interior whitespace (a TRAILING space IS trimmed — see the trim test above)
      '../../etc/passwd',
      '-leading-dash',
      '.leading-dot',
    ]) {
      expect(sanitizeClientVersion(bad), `should reject ${JSON.stringify(bad)}`).toBeNull()
    }
  })
})

describe('readClientVersionHeaders', () => {
  it('reads both headers and reports them as reported', () => {
    const c = readClientVersionHeaders({
      [PLUGIN_VERSION_HEADER]: '0.1.27',
      [CLIENT_VERSION_HEADER]: '2.1.212',
    })
    expect(c).toEqual({ pluginVersion: '0.1.27', cliVersion: '2.1.212', platform: null, surface: null, reported: true })
  })

  it('treats the two fields INDEPENDENTLY — one bad value must not blind the other', () => {
    const c = readClientVersionHeaders({
      [PLUGIN_VERSION_HEADER]: '0.1.27',
      [CLIENT_VERSION_HEADER]: 'garbage value with spaces',
    })
    expect(c.pluginVersion).toBe('0.1.27')
    expect(c.cliVersion).toBeNull()
    expect(c.reported).toBe(true)
  })

  it('reported=false only when NEITHER value survived — the "leave the columns alone" signal', () => {
    expect(readClientVersionHeaders({}).reported).toBe(false)
    expect(readClientVersionHeaders(undefined).reported).toBe(false)
    expect(readClientVersionHeaders(null).reported).toBe(false)
    expect(readClientVersionHeaders({ [PLUGIN_VERSION_HEADER]: '  ' }).reported).toBe(false)
  })

  it('takes the FIRST value of a repeated header rather than joining them', () => {
    const c = readClientVersionHeaders({ [PLUGIN_VERSION_HEADER]: ['0.1.27', '0.1.26'] })
    expect(c.pluginVersion).toBe('0.1.27')
  })

  it('ignores unrelated headers', () => {
    const c = readClientVersionHeaders({ authorization: 'Bearer secret', 'user-agent': '1.2.3' })
    expect(c).toEqual({ pluginVersion: null, cliVersion: null, platform: null, surface: null, reported: false })
  })

  it('reads platform and surface independently, and either alone counts as reported (#412)', () => {
    expect(readClientVersionHeaders({ [CLIENT_PLATFORM_HEADER]: 'win32-x64' })).toMatchObject({
      platform: 'win32-x64',
      surface: null,
      reported: true,
    })
    expect(readClientVersionHeaders({ [CLIENT_SURFACE_HEADER]: 'sdk-cli' })).toMatchObject({
      platform: null,
      surface: 'sdk-cli',
      reported: true,
    })
    const junk = readClientVersionHeaders({ [CLIENT_PLATFORM_HEADER]: 'win32 x64', [CLIENT_SURFACE_HEADER]: 'cli' })
    expect(junk).toMatchObject({ platform: null, surface: 'cli' })
  })
})

describe('readSetupModeHeader — a closed set (mig 0150)', () => {
  it.each(['full', 'emit-only', ' full '])('accepts %j', (v) => {
    expect(readSetupModeHeader({ [SETUP_MODE_HEADER]: v })).toBe(v.trim())
  })

  it.each(['degraded', 'FULL', 'emit_only', '', 'full,emit-only'])('maps %j to null', (v) => {
    expect(readSetupModeHeader({ [SETUP_MODE_HEADER]: v })).toBeNull()
  })

  it('is null when absent, and takes the first of a repeated header', () => {
    expect(readSetupModeHeader({})).toBeNull()
    expect(readSetupModeHeader(undefined)).toBeNull()
    expect(readSetupModeHeader({ [SETUP_MODE_HEADER]: ['emit-only', 'full'] })).toBe('emit-only')
  })
})
