// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { consola } from 'consola'
import { checkDatabaseUrlTls, warnOnInsecureDatabaseTls } from '../../../scripts/preflight'

describe('checkDatabaseUrlTls', () => {
  it('silent for loopback hosts regardless of sslmode', () => {
    expect(checkDatabaseUrlTls('postgres://u:p@localhost:5432/db').insecure).toBe(false)
    expect(checkDatabaseUrlTls('postgres://u:p@127.0.0.1:5432/db').insecure).toBe(false)
    expect(checkDatabaseUrlTls('postgres://u:p@[::1]:5432/db').insecure).toBe(false)
  })

  it('silent for a non-loopback host with sslmode=verify-full', () => {
    const r = checkDatabaseUrlTls('postgres://u:p@pg.example.com:5432/db?sslmode=verify-full')
    expect(r.insecure).toBe(false)
    expect(r.host).toBe('pg.example.com')
  })

  it('warns for a non-loopback host with sslmode=require (the pre-fix default — rejectUnauthorized=false)', () => {
    const r = checkDatabaseUrlTls('postgres://u:p@pg.example.com:5432/db?sslmode=require')
    expect(r.insecure).toBe(true)
    expect(r.reason).toBe('sslmode=require')
  })

  it('warns for a non-loopback host with no sslmode at all', () => {
    const r = checkDatabaseUrlTls('postgres://u:p@pg.example.com:5432/db')
    expect(r.insecure).toBe(true)
    expect(r.reason).toBe('no sslmode set')
  })

  it('warns for a docker/compose-network hostname (not loopback, even though "local")', () => {
    const r = checkDatabaseUrlTls('postgresql://tokenscope:tokenscope@tokenscope-postgres:5432/tokenscope')
    expect(r.insecure).toBe(true)
  })

  it('silent when DATABASE_URL is unset or unparseable (a different check owns that failure mode)', () => {
    expect(checkDatabaseUrlTls(undefined).insecure).toBe(false)
    expect(checkDatabaseUrlTls('not a url').insecure).toBe(false)
  })
})

describe('warnOnInsecureDatabaseTls', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('calls consola.warn for an insecure non-loopback URL', () => {
    const spy = vi.spyOn(consola, 'warn').mockImplementation(() => undefined as never)
    warnOnInsecureDatabaseTls({ DATABASE_URL: 'postgres://u:p@pg.example.com:5432/db' } as NodeJS.ProcessEnv)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![0]).toMatch(/verify-full/)
  })

  it('stays silent for loopback', () => {
    const spy = vi.spyOn(consola, 'warn').mockImplementation(() => undefined as never)
    warnOnInsecureDatabaseTls({ DATABASE_URL: 'postgres://u:p@localhost:5432/db' } as NodeJS.ProcessEnv)
    expect(spy).not.toHaveBeenCalled()
  })

  it('stays silent for verify-full', () => {
    const spy = vi.spyOn(consola, 'warn').mockImplementation(() => undefined as never)
    warnOnInsecureDatabaseTls({
      DATABASE_URL: 'postgres://u:p@pg.example.com:5432/db?sslmode=verify-full',
    } as NodeJS.ProcessEnv)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('infra/modules/keyvault-secrets.bicep — the single upstream cause', () => {
  it('constructs database-url with sslmode=verify-full, never sslmode=require', () => {
    const bicepPath = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      'infra',
      'modules',
      'keyvault-secrets.bicep',
    )
    const body = readFileSync(bicepPath, 'utf8')
    const valueLine = body.split('\n').find((l) => l.includes("value: 'postgresql://"))
    expect(valueLine, 'database-url secret value line not found').toBeTruthy()
    expect(valueLine).toContain('sslmode=verify-full')
    expect(valueLine).not.toContain('sslmode=require')
  })
})
