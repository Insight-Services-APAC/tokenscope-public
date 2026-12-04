import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DIRS = ['plugin/scripts', 'copilot-plugin/scripts'].map((d) => join(process.cwd(), d))
const LIBRARIES = new Set(['ps-json.ps1', 'claude-config-dir.ps1'])

const scripts = DIRS.flatMap((d) =>
  readdirSync(d)
    .filter((f) => f.endsWith('.ps1'))
    .map((f) => ({ name: `${d.split('/').slice(-2).join('/')}/${f}`, file: f, src: readFileSync(join(d, f), 'utf8') })),
)
const entries = scripts.filter((s) => !LIBRARIES.has(s.file))

const statements = (src: string) =>
  src
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))

describe('every shipped .ps1', () => {
  it('there are scripts to check', () => {
    expect(entries.map((s) => s.file)).toEqual(
      expect.arrayContaining(['otel-headers-helper.ps1', 'claude-redeem.ps1', 'status.ps1', 'device-id.ps1']),
    )
  })

  it.each(entries.map((s) => [s.name, s.src]))('%s: PSModulePath first, then the Windows PATH pin', (_n, src) => {
    const [first, second] = statements(src)
    expect(first).toMatch(/^\$env:PSModulePath = .*\$PSHOME/)
    expect(second).toBe(
      "if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) { $env:PATH = [Environment]::SystemDirectory + ';' + [Environment]::SystemDirectory + '\\WindowsPowerShell\\v1.0' }",
    )
  })

  it.each(scripts.map((s) => [s.name, s.src]))('%s: TLS 1.2 is OR-ed in, never assigned', (_n, src) => {
    for (const line of statements(src).filter((l) => /SecurityProtocol\s*=/.test(l))) {
      expect(line).toMatch(/SecurityProtocol\s*=\s*\[(System\.)?Net\.ServicePointManager\]::SecurityProtocol\s+-bor\s/)
    }
  })

  it.each(scripts.map((s) => [s.name, s.src]))('%s: files are replaced atomically, never with Move-Item', (_n, src) => {
    expect(statements(src).filter((l) => /\bMove-Item\b/.test(l))).toEqual([])
  })

  it.each(scripts.map((s) => [s.name, s.src]))('%s: no Invoke-WebRequest / Invoke-RestMethod', (_n, src) => {
    expect(statements(src).filter((l) => /Invoke-(WebRequest|RestMethod)\b/.test(l))).toEqual([])
  })

  it.each(scripts.map((s) => [s.name, s.src]))('%s: an HttpClient request has one deadline and follows no redirect', (_n, src) => {
    if (!/System\.Net\.Http\.HttpClient\b/.test(src)) return
    expect(src).toMatch(/\[(System\.)?Net\.ServicePointManager\]::Expect100Continue = \$false/)
    expect(src).toMatch(/\[(System\.)?Net\.ServicePointManager\]::SecurityProtocol = /)
    expect(src).toContain('$req.Headers.ExpectContinue = $false')
    expect(src).toContain('.AllowAutoRedirect = $false')
    expect(src).not.toMatch(/AllowAutoRedirect = \$true/)
    expect(src).toMatch(/\$client\.Timeout = \[TimeSpan\]::FromMilliseconds\(/)
    expect(src).toContain('[System.Net.Http.HttpCompletionOption]::ResponseContentRead')
    expect(src).not.toContain('ResponseHeadersRead')
    expect(src).toMatch(/Microsoft\.PowerShell\.Utility\\Add-Type -AssemblyName System\.Net\.Http/)
  })
})
