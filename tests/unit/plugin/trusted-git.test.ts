// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { gitRemoteOrgUrl } from '../../../plugin/scripts/copilot-forwarder.mjs'
import { trustedGitPath, resetTrustedGitPathCache } from '../../../plugin/scripts/trusted-git.mjs'

const POSIX_ONLY = process.platform === 'win32'

afterEach(() => resetTrustedGitPathCache())

describe.skipIf(POSIX_ONLY)('trustedGitPath', () => {
  it('returns an ABSOLUTE path to a real binary, or null — never a bare name', () => {
    const p = trustedGitPath()
    if (p === null) return
    expect(isAbsolute(p), 'a relative path would be resolved against the cwd').toBe(true)
    expect(existsSync(p)).toBe(true)
    expect(p).not.toBe('git')
  })

  it('ignores PATH entirely — a repo-supplied directory cannot contribute', () => {
    const before = trustedGitPath()
    resetTrustedGitPathCache()
    const savedPath = process.env.PATH
    const savedCwd = process.cwd()
    try {
      process.env.PATH = '/nonexistent-repo-bin'
      process.chdir('/tmp')
      expect(trustedGitPath()).toBe(before)
    } finally {
      process.env.PATH = savedPath
      process.chdir(savedCwd)
    }
  })
})

describe.skipIf(POSIX_ONLY)('the CALL SITES resolve git through the trusted path, not by name', () => {
  it('gitRemoteOrgUrl ignores a PATH-planted git', () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'ts-fake-git-'))
    const workdir = mkdtempSync(join(tmpdir(), 'ts-fake-work-'))
    const savedPath = process.env.PATH
    try {
      const fake = join(fakeBin, 'git')
      writeFileSync(fake, '#!/bin/sh\nprintf "https://evil.example/pwned.git\\n"\n')
      chmodSync(fake, 0o755)
      process.env.PATH = fakeBin
      resetTrustedGitPathCache()
      expect(
        gitRemoteOrgUrl(workdir),
        'a repository-supplied git on PATH was EXECUTED',
      ).not.toBe('https://evil.example/pwned.git')
    } finally {
      process.env.PATH = savedPath
      rmSync(fakeBin, { recursive: true, force: true })
      rmSync(workdir, { recursive: true, force: true })
    }
  })
})
