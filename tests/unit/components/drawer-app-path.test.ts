import { describe, it, expect } from 'vitest'
import { appPath } from '../../../app/components/inbox/drawer-copy'

describe('appPath', () => {
  it('keeps an app path, with its query', () => {
    expect(appPath('/projects/ACME-1')).toBe('/projects/ACME-1')
    expect(appPath('/reporting/teammate/abc?src=region%3A1&from=2026-11-01')).toBe('/reporting/teammate/abc?src=region%3A1&from=2026-11-01')
  })

  it.each([
    ['another site', 'https://evil.example/'],
    ['protocol-relative', '//evil.example'],
    ['backslash', '/\\evil.example'],
    ['a newline the browser drops', '/\n//evil.example'],
    ['a tab', '/\t/evil.example'],
    ['a carriage return', '/\r//evil.example'],
    ['script', 'javascript:alert(1)'],
    ['relative', 'projects/ACME-1'],
    ['empty', ''],
  ])('drops %s', (_why, raw) => {
    expect(appPath(raw)).toBeNull()
  })

  it('drops nothing to begin with', () => {
    expect(appPath(null)).toBeNull()
  })
})
