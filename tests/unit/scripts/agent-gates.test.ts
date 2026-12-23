import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitShape, eslintEntry, isCommit } from '../../../scripts/check-commit-lint.mjs'
import {
  CODE_PATHS,
  RISK_PATHS,
  codeFingerprint,
  decide,
  earlierReviewCovers,
  formatReport,
  isPush,
  isRiskPath,
  newCodeFiles,
  parseLedger,
  parseReviewOutput,
  pushSkipsReview,
  reviewedFingerprints,
} from '../../../scripts/check-external-review.mjs'

describe('lint gate: which commands are commits', () => {
  it('matches commits, including chained and env-prefixed ones', () => {
    for (const c of ['git commit -m x', 'git add -A && git commit -q -F - <<EOF\nm\nEOF', 'GIT_X=1 git commit --amend']) {
      expect(isCommit(c), c).toBe(true)
    }
  })
  it('recognises the forms the backlink gate does (newlines, wrappers, global options)', () => {
    for (const c of ['echo hi\ngit commit -m x', 'git -C repo commit -m x']) {
      expect(isCommit(c), c).toBe(true)
    }
    for (const c of ['/usr/bin/git -c a=b commit -m x', 'command git commit']) {
      expect(isCommit(c), c).toBe(false)
    }
    for (const c of ['echo hi\ngit push', 'git -C repo push', 'command git push -q', '/usr/bin/git --no-pager push']) {
      expect(isPush(c), c).toBe(true)
    }
    expect(isPush('git status && echo push')).toBe(false)
  })

  it('lints unstaged and untracked files only when the command stages them', () => {
    expect(commitShape('git commit -m x')).toEqual({ commit: true, stages: false })
    expect(commitShape('git add -A && git commit -m x')).toEqual({ commit: true, stages: true })
    expect(commitShape('git commit -am x')).toEqual({ commit: true, stages: true })
    expect(commitShape('git commit --all -m x')).toEqual({ commit: true, stages: true })
    expect(commitShape('git -C r add f.ts\ngit commit -m x')).toEqual({ commit: true, stages: true })
  })

  it('ignores everything else', () => {
    for (const c of ['git status', 'git log --grep commit', 'echo git commit', 'npm run lint']) {
      expect(isCommit(c), c).toBe(false)
    }
  })
})

describe('external-review gate', () => {
  const trees = (overrides: Record<string, string>) => (args: string[]) => {
    const [ref, path] = args[1]!.split(':')
    const t = overrides[`${ref}:${path}`]
    if (t === undefined) throw new Error('missing')
    return t
  }

  it('the fingerprint covers exactly the code trees: a docs change leaves it equal', () => {
    const base = Object.fromEntries(CODE_PATHS.map((p) => [`A:${p}`, `tree-${p}`]))
    const sameCode = Object.fromEntries(CODE_PATHS.map((p) => [`B:${p}`, `tree-${p}`]))
    const changed = { ...Object.fromEntries(CODE_PATHS.map((p) => [`C:${p}`, `tree-${p}`])), 'C:plugin': 'tree-plugin-2' }
    const git = trees({ ...base, ...sameCode, ...changed })
    expect(codeFingerprint('A', git)).toBe(codeFingerprint('B', git))
    expect(codeFingerprint('C', git)).not.toBe(codeFingerprint('A', git))
  })

  it('allows non-push commands, unchanged code, reviewed code and the explicit skip', () => {
    const reviewed = new Set(['fp-reviewed'])
    expect(decide({ command: 'git status', head: 'x', base: 'y', reviewed }).allow).toBe(true)
    expect(decide({ command: 'git push', head: 'same', base: 'same', reviewed }).allow).toBe(true)
    expect(decide({ command: 'git push -q', head: 'fp-reviewed', base: 'old', reviewed }).allow).toBe(true)
    expect(decide({ command: 'SKIP_EXTERNAL_REVIEW=1 git push', head: 'new', base: 'old', reviewed }).allow).toBe(true)
  })

  it('refuses a push of code no external review covers', () => {
    expect(decide({ command: 'cd x && git push', head: 'new', base: 'old', reviewed: new Set() }).allow).toBe(false)
    for (const c of ['cd ../other && git push', 'git -C ../other push', 'git push origin feature:main', 'git push --all']) {
      const d = decide({ command: c, head: 'fp-reviewed', base: 'old', reviewed: new Set(['fp-reviewed']), branch: 'feat/x' })
      expect(d.allow, c).toBe(false)
      expect(d.unmodelled, c).toBeTruthy()
    }
    for (const c of ['sh -c "git push origin main"', 'env --chdir=../o git push', 'FOO=1 sh -c "git push"', 'git --config-env push.default=PD push']) {
      expect(isPush(c), c).toBe(true)
      expect(decide({ command: c, head: 'fp-reviewed', base: 'old', reviewed: new Set(['fp-reviewed']) }).allow, c).toBe(false)
    }
    expect(decide({ command: 'git push -u origin feat/x', head: 'fp-reviewed', base: 'old', reviewed: new Set(['fp-reviewed']), branch: 'feat/x' }).allow).toBe(true)
    expect(decide({ command: 'git push --force-with-lease', head: 'new', base: 'old', reviewed: new Set(['other']) }).allow).toBe(false)
  })

  it('the emergency skip counts only as an env assignment on the push itself', () => {
    expect(pushSkipsReview('SKIP_EXTERNAL_REVIEW=1 git push')).toBe(true)
    expect(pushSkipsReview('A=b SKIP_EXTERNAL_REVIEW=1 git push -q')).toBe(true)
    for (const c of [
      'echo SKIP_EXTERNAL_REVIEW=1 && git push',
      'git push --push-option=SKIP_EXTERNAL_REVIEW=1',
      'SKIP_EXTERNAL_REVIEW=1 git status\ngit push',
      'SKIP_EXTERNAL_REVIEW=0 git push',
    ]) {
      expect(pushSkipsReview(c), c).toBe(false)
      expect(decide({ command: c, head: 'new', base: 'old', reviewed: new Set() }).allow, c).toBe(false)
    }
  })

  it('root manifests and workflows count as code', () => {
    for (const p of ['package.json', 'package-lock.json', 'nuxt.config.ts', 'Dockerfile', '.github/workflows', '.claude/settings.json']) {
      expect(CODE_PATHS).toContain(p)
    }
  })

  it('only a file main changed and HEAD carries as main has it is not new', () => {
    const z = (...f: string[]) => f.map((x) => `${x}\0`).join('')
    const diffs: Record<string, string> = {
      'origin/feat..HEAD': z('app/a.vue', 'server/b.ts', 'scripts/c.mjs', 'app/revert.vue'),
      'fork..origin/main': z('app/a.vue', 'server/b.ts'),
      'origin/main..HEAD': z('server/b.ts', 'scripts/c.mjs', 'app/own.vue', 'infra/newer-on-main.bicep'),
      'fork..HEAD': z('server/b.ts', 'scripts/c.mjs', 'app/own.vue'),
    }
    const git = (args: string[]) => {
      if (args[0] === 'merge-base') return 'fork'
      expect(args.slice(0, 5)).toEqual(['diff', '--name-only', '-z', '--no-renames', '--no-relative'])
      expect(args.slice(args.indexOf('--') + 1).every((p) => p.startsWith(':(top)'))).toBe(true)
      return diffs[`${args[5]}..${args[6]}`] ?? ''
    }
    expect(newCodeFiles('origin/feat', git)).toEqual(['server/b.ts', 'scripts/c.mjs', 'app/revert.vue'])
    expect(newCodeFiles('origin/main', git)).toEqual(['server/b.ts', 'scripts/c.mjs', 'app/own.vue'])
    expect(newCodeFiles('origin/feat', () => { throw new Error('no origin/main') })).toBeNull()
    expect(newCodeFiles('origin/feat', (a: string[]) => (a[0] === 'merge-base' ? '' : z('app/a.vue')))).toBeNull()
    expect(newCodeFiles('origin/main', (a: string[]) => (a[0] === 'merge-base' ? '' : z('app/a.vue')))).toBeNull()
  })

  it('decide: nothing new is allowed; something new still needs the review; unknown falls back', () => {
    const base = { command: 'git push', head: 'new', base: 'old', reviewed: new Set<string>() }
    expect(decide({ ...base, newCode: [] })).toEqual({ allow: true, reason: 'only code already on origin/main' })
    expect(decide({ ...base, newCode: ['server/b.ts'] }).allow).toBe(false)
    expect(decide({ ...base, newCode: null }).allow).toBe(false)
    expect(decide({ ...base, newCode: ['server/b.ts'], reviewed: new Set(['new']) }).allow).toBe(true)
    expect(decide({ ...base, command: 'cd ../other && git push', newCode: [] }).allow).toBe(false)
  })

  it('in a real repository: merging main needs no review, an edit on top of it does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-merge-'))
    const g = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    const write = (p: string, s: string) => {
      spawnSync('mkdir', ['-p', join(dir, p, '..')])
      writeFileSync(join(dir, p), s)
    }
    try {
      g('init', '-q', '-b', 'main')
      g('config', 'user.email', 't@x.test')
      g('config', 'user.name', 't')
      write('server/usage/a.ts', 'a1\n')
      write('app/b.vue', 'b1\n')
      g('add', '.')
      g('commit', '-q', '-m', 'base')
      g('checkout', '-q', '-b', 'feat')
      write('app/b.vue', 'b-feat\n')
      g('commit', '-q', '-am', 'feat change')
      g('update-ref', 'refs/remotes/origin/feat', 'HEAD')
      g('checkout', '-q', 'main')
      write('server/usage/a.ts', 'a-main\n')
      g('commit', '-q', '-am', 'another PR merged')
      g('update-ref', 'refs/remotes/origin/main', 'HEAD')
      g('checkout', '-q', 'feat')
      g('merge', '-q', '--no-edit', 'origin/main')
      const inRepo = (args: string[]) => g(...args)
      expect(newCodeFiles('origin/feat', inRepo)).toEqual([])
      g('config', 'remote.origin.url', dir)
      g('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
      g('config', 'branch.feat.remote', 'origin')
      g('config', 'branch.feat.merge', 'refs/heads/feat')
      const status = () =>
        spawnSync('node', [join(__dirname, '../../../scripts/check-external-review.mjs'), '--status'], { cwd: dir, encoding: 'utf8' }).stdout
      expect(status()).toContain('push allowed (only code already on origin/main, against origin/feat)')
      g('config', 'push.default', 'matching')
      expect(status()).toContain('push refused whatever the review')
      g('config', '--unset', 'push.default')
      const hook = () =>
        spawnSync('node', [join(__dirname, '../../../scripts/check-external-review.mjs'), '--hook'], {
          cwd: dir,
          encoding: 'utf8',
          input: JSON.stringify({ tool_input: { command: 'git push' } }),
        }).stdout
      expect(hook()).toBe('')
      const fromApp = (args: string[]) => {
        const r = spawnSync('git', args, { cwd: join(dir, 'app'), encoding: 'utf8' })
        if (r.status !== 0) throw new Error(r.stderr)
        return r.stdout.trim()
      }
      write('server/usage/a.ts', 'a-main plus an edit\n')
      g('commit', '-q', '-am', 'edit after the merge')
      expect(newCodeFiles('origin/feat', inRepo)).toEqual(['server/usage/a.ts'])
      expect(newCodeFiles('origin/feat', fromApp)).toEqual(['server/usage/a.ts'])
      g('config', 'diff.relative', 'true')
      expect(newCodeFiles('origin/feat', fromApp)).toEqual(['server/usage/a.ts'])
      g('config', '--unset', 'diff.relative')
      expect(hook()).toContain('"permissionDecision":"deny"')
      expect(hook()).toContain('server/usage/a.ts')
      g('update-ref', 'refs/remotes/origin/feat', 'HEAD')
      write('app/b.vue', 'b1\n')
      g('commit', '-q', '-am', 'revert the feat change')
      expect(newCodeFiles('origin/feat', inRepo)).toEqual(['app/b.vue'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('in a real repository: files main changed after the branch left it are not the branch’s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-behind-'))
    const g = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    const write = (p: string, s: string) => {
      spawnSync('mkdir', ['-p', join(dir, p, '..')])
      writeFileSync(join(dir, p), s)
    }
    const inRepo = (args: string[]) => g(...args)
    try {
      g('init', '-q', '-b', 'main')
      g('config', 'user.email', 't@x.test')
      g('config', 'user.name', 't')
      write('server/usage/a.ts', 'a1\n')
      write('app/b.vue', 'b1\n')
      g('add', '.')
      g('commit', '-q', '-m', 'base')
      g('checkout', '-q', '-b', 'feat')
      write('app/b.vue', 'b-feat\n')
      g('commit', '-q', '-am', 'feat change')
      g('checkout', '-q', 'main')
      write('server/usage/a.ts', 'a-main\n')
      g('commit', '-q', '-am', 'another PR merged')
      g('update-ref', 'refs/remotes/origin/main', 'HEAD')
      g('checkout', '-q', 'feat')
      expect(newCodeFiles('origin/main', inRepo)).toEqual(['app/b.vue'])
      write('server/usage/a.ts', 'a-feat\n')
      g('commit', '-q', '-am', 'a risky change of its own')
      expect(newCodeFiles('origin/main', inRepo)).toEqual(['app/b.vue', 'server/usage/a.ts'])
      write('server/usage/a.ts', 'a-main\n')
      g('commit', '-q', '-am', 'the same content main has')
      expect(newCodeFiles('origin/main', inRepo)).toEqual(['app/b.vue'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('in a real repository: what a conflict with main was resolved to counts as the branch’s own', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-conflict-'))
    const run = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
    const g = (...args: string[]) => {
      const r = run(...args)
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    const file = 'server/usage/a.ts'
    const write = (s: string) => {
      spawnSync('mkdir', ['-p', join(dir, file, '..')])
      writeFileSync(join(dir, file), s)
    }
    try {
      g('init', '-q', '-b', 'main')
      g('config', 'user.email', 't@x.test')
      g('config', 'user.name', 't')
      write('base\n')
      g('add', '.')
      g('commit', '-q', '-m', 'base')
      g('checkout', '-q', '-b', 'feat')
      write('feat\n')
      g('commit', '-q', '-am', 'feat change')
      const feat = g('rev-parse', 'HEAD')
      g('checkout', '-q', 'main')
      write('main\n')
      g('commit', '-q', '-am', 'another PR merged')
      g('update-ref', 'refs/remotes/origin/main', 'HEAD')
      const resolvedTo = (content: string) => {
        g('checkout', '-q', '-B', 'feat', feat)
        expect(run('merge', 'origin/main').status, 'the merge must conflict').toBe(1)
        write(content)
        g('commit', '-q', '-am', 'merge main')
        return newCodeFiles('origin/main', (args: string[]) => g(...args))
      }
      expect(resolvedTo('neither side\n')).toEqual([file])
      expect(resolvedTo('feat\n'), 'main’s change dropped').toEqual([file])
      expect(resolvedTo('base\n'), 'both changes dropped').toEqual([file])
      expect(resolvedTo('main\n')).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the ledger’s first column', () => {
    expect(reviewedFingerprints('fp1\tsha\tts\t/path\nfp2\tsha\n\n')).toEqual(new Set(['fp1', 'fp2']))
  })

  describe('risk paths: a review is required only where a change is risky', () => {
    const base = { command: 'git push', head: 'new', base: 'old', reviewed: new Set<string>() }

    it('RISK_PATHS covers money, schema, auth and deploy, all inside CODE_PATHS', () => {
      for (const f of ['server/usage/x.ts', 'server/mcp/reclassify.ts', 'server/utils/tag-session.ts', 'drizzle/migrations/0001.sql', 'server/auth/a.ts', 'server/db/rls.ts', 'server/db/request-rls.ts', 'shared/auth/b.ts', 'infra/main.bicep', '.github/workflows/ci.yml', 'tools/publish/p.sh', 'scripts/build.sh']) {
        expect(isRiskPath(f), f).toBe(true)
        expect(CODE_PATHS.some((c) => f === c || f.startsWith(`${c}/`)), f).toBe(true)
      }
      for (const f of ['app/pages/index.vue', 'server/api/me.get.ts', 'server/mcp/tools.ts', 'docs/x.md', 'scripts/check-x.mjs']) expect(isRiskPath(f), f).toBe(false)
      expect(RISK_PATHS.length).toBeGreaterThan(10)
    })

    it('a push touching only non-risk code is allowed without a review', () => {
      expect(decide({ ...base, newCode: ['app/a.vue', 'server/api/me.get.ts'], newRisk: [] })).toEqual({ allow: true, reason: 'no risk path touched' })
    })

    it('a risk-path push without a review is refused; unknown change set stays refused', () => {
      expect(decide({ ...base, newCode: ['server/usage/a.ts'], newRisk: ['server/usage/a.ts'] }).allow).toBe(false)
      expect(decide({ ...base, newCode: null, newRisk: null }).allow).toBe(false)
      expect(decide({ ...base, newCode: ['server/usage/a.ts'], newRisk: ['server/usage/a.ts'], command: 'git push origin x:main', branch: 'x' }).unmodelled).toBeTruthy()
      expect(decide({ ...base, newCode: ['server/usage/a.ts'], newRisk: ['server/usage/a.ts'], command: 'SKIP_EXTERNAL_REVIEW=1 git push' }).allow).toBe(true)
    })

    it('an earlier review covers the head only when no risk file changed since it', () => {
      const git = (changed: string[], ancestor = true) => (args: string[]) => {
        if (args[0] === 'merge-base') {
          if (!ancestor) throw new Error('not an ancestor')
          return ''
        }
        return changed.map((f) => `${f}\0`).join('')
      }
      const risk = ['server/usage/a.ts']
      expect(earlierReviewCovers(['R'], risk, git(['app/b.vue']))).toBe(true)
      expect(earlierReviewCovers(['R'], risk, git(['app/b.vue', 'server/usage/a.ts']))).toBe(false)
      expect(earlierReviewCovers(['R'], risk, git(['app/b.vue'], false))).toBe(false)
      expect(earlierReviewCovers([], risk, git([]))).toBe(false)
      expect(earlierReviewCovers(['R'], null, git([]))).toBe(false)
      expect(decide({ ...base, newCode: risk, newRisk: risk, coveredEarlier: true }).allow).toBe(true)
      expect(decide({ ...base, newCode: risk, newRisk: risk, coveredEarlier: false }).allow).toBe(false)
    })

    it('parses credits, tokens and the findings count from both captured reviews', () => {
      const read = (n: string) => readFileSync(join(process.cwd(), 'tests/fixtures/external-review', n), 'utf8')
      expect(parseReviewOutput(read('choice-review.out'))).toEqual({ credits: 12.21, tokens: '↑374.5k ↓4.0k', findings: 5 })
      expect(parseReviewOutput(read('form-review.out'))).toEqual({ credits: 23.68, tokens: '↑1.6m ↓6.7k', findings: 6 })
      expect(parseReviewOutput('No findings')).toEqual({ credits: null, tokens: null, findings: 0 })
    })

    it('an old four-column ledger line still parses; the report totals old and new lines', () => {
      const entries = parseLedger('fp1\tsha1\t2026-11-01T00:00:00Z\t/f\nfp2\tsha2\t2026-12-01T00:00:00Z\t/g\t23.68\t↑1.6m ↓6.7k\t6\n')
      expect(entries[0]).toMatchObject({ fp: 'fp1', credits: null, tokens: null, findings: null })
      expect(entries[1]).toMatchObject({ fp: 'fp2', credits: 23.68, tokens: '↑1.6m ↓6.7k', findings: 6 })
      expect(reviewedFingerprints('fp1\tsha1\tts\t/f\nfp2\tsha2\tts\t/g\t1\t-\t0\n')).toEqual(new Set(['fp1', 'fp2']))
      const report = formatReport(entries)
      expect(report).toContain('2026-12-01  credits 23.68  tokens ↑1.6m ↓6.7k  findings 6')
      expect(report).toContain('total: 2 reviews, credits 23.68, tokens ↑1600000 ↓6700, findings 6')
    })

    it('in a real repository: a review at an earlier head counts until a risk path changes again', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gate-risk-'))
      const g = (...args: string[]) => {
        const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
        if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
        return r.stdout.trim()
      }
      const write = (p: string, t: string) => {
        spawnSync('mkdir', ['-p', join(dir, p, '..')])
        writeFileSync(join(dir, p), t)
      }
      const script = join(process.cwd(), 'scripts/check-external-review.mjs')
      const run = (...a: string[]) => spawnSync('node', [script, ...a], { cwd: dir, encoding: 'utf8' })
      const status = () => run('--status').stdout
      const hook = () =>
        spawnSync('node', [script, '--hook'], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ tool_input: { command: 'git push' } }) }).stdout
      try {
        g('init', '-q', '-b', 'main')
        g('config', 'user.email', 't@x.test')
        g('config', 'user.name', 't')
        write('server/usage/a.ts', 'a1\n')
        write('app/b.vue', 'b1\n')
        g('add', '.')
        g('commit', '-q', '-m', 'base')
        g('update-ref', 'refs/remotes/origin/main', 'HEAD')
        g('checkout', '-q', '-b', 'feat')
        write('app/b.vue', 'b2\n')
        g('commit', '-q', '-am', 'non-risk only')
        expect(status()).toContain('push allowed (no risk path touched')
        expect(hook()).toBe('')
        write('server/usage/a.ts', 'a2\n')
        g('commit', '-q', '-am', 'risk change')
        expect(status()).toContain('push needs an external review (risk path changed against origin/main: server/usage/a.ts)')
        const deny = hook()
        expect(deny).toContain('"permissionDecision":"deny"')
        expect(deny).toContain('scripts/external-review-prompt.md')
        expect(deny).toContain('server/usage/a.ts')
        const rec = run('--record', join(process.cwd(), 'tests/fixtures/external-review/form-review.out'))
        expect(rec.stdout).toContain('credits 23.68')
        expect(status()).toContain('push allowed (reviewed')
        const ledger = readFileSync(join(dir, '.git/tokenscope-reviewed-code'), 'utf8').trim().split('\t')
        expect(ledger.slice(4)).toEqual(['23.68', '↑1.6m ↓6.7k', '6'])
        write('app/b.vue', 'b3\n')
        g('commit', '-q', '-am', 'non-risk after the review')
        expect(status()).toContain('push allowed (reviewed at an earlier head; no risk path touched since')
        expect(hook()).toBe('')
        write('server/usage/a.ts', 'a3\n')
        g('commit', '-q', '-am', 'risk again')
        expect(status()).toContain('push needs an external review')
        expect(hook()).toContain('"permissionDecision":"deny"')
        expect(run('--report').stdout).toContain('total: 1 reviews, credits 23.68')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
})

describe('commit-lint hook: a wrapped or relocated commit is refused', () => {
  const run = (command: string) =>
    spawnSync(process.execPath, ['scripts/check-commit-lint.mjs'], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' }).stdout
  it('launches ESLint through Node, not the .bin shim (eslint.cmd will not spawn on Windows)', () => {
    expect(eslintEntry()).toMatch(/eslint[\\/]bin[\\/]eslint\.js$/)
    expect(readFileSync('scripts/check-commit-lint.mjs', 'utf8')).toContain('spawnSync(process.execPath, [eslint')
  })

  it('a lint error refuses the commit (ESLint really runs)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lint-gate-'))
    try {
      spawnSync('git', ['init', '-q', dir])
      symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'junction')
      writeFileSync(join(dir, 'eslint.config.mjs'), "export default [{ rules: { 'no-unused-vars': 'error' } }]\n")
      writeFileSync(join(dir, 'bad.mjs'), 'const unused = 1\n')
      spawnSync('git', ['-C', dir, 'add', 'bad.mjs'])
      const out = spawnSync(process.execPath, [join(process.cwd(), 'scripts/check-commit-lint.mjs')], {
        cwd: dir,
        input: JSON.stringify({ tool_input: { command: 'git commit -m x' } }),
        encoding: 'utf8',
        timeout: 60_000,
      }).stdout
      expect(out).toContain('"permissionDecision":"deny"')
      expect(out).toContain('eslint reports errors')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 70_000)

  it('denies sh -c "git commit", and stays silent for a non-commit', () => {
    expect(run('sh -c "git commit -m x"')).toContain('"permissionDecision":"deny"')
    expect(run('sh -c "ls"')).toBe('')
    expect(run('FOO=1 sh -c "git commit -m x"')).toContain('"permissionDecision":"deny"')
    for (const c of ['git -C ../other commit -m x', 'git -C../other commit -m x', 'cd ../other && git commit -m x', 'GIT_DIR=../o/.git git commit -m x', '/usr/bin/git -c a=b commit -m x', 'command git commit']) {
      expect(run(c), c).toContain('"permissionDecision":"deny"')
    }
  })
})
