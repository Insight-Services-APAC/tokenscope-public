// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { missing, outdated } from '../../../scripts/check-installed-packages.mjs'

describe('installed packages against the lockfile', () => {
  const locked = {
    '': { version: '1.0.0' },
    'node_modules/vue': { version: '3.5.47' },
    'node_modules/a/node_modules/b': { version: '2.0.0' },
    'node_modules/other-platform': { version: '1.0.0', optional: true },
  }

  it('names a package at another version, nested ones included', () => {
    const installed = { 'node_modules/vue': { version: '3.5.45' }, 'node_modules/a/node_modules/b': { version: '1.0.0' } }
    expect(outdated(locked, installed)).toEqual(['vue 3.5.45, lockfile 3.5.47', 'a/node_modules/b 1.0.0, lockfile 2.0.0'])
  })

  it('names a missing package, but not an optional one for another platform', () => {
    expect(missing(locked, { 'node_modules/vue': { version: '3.5.47' } })).toEqual(['a/node_modules/b not installed'])
  })

  it('is quiet when every package matches', () => {
    const installed = { 'node_modules/vue': { version: '3.5.47' }, 'node_modules/a/node_modules/b': { version: '2.0.0' } }
    expect([...outdated(locked, installed), ...missing(locked, installed)]).toEqual([])
  })
})
