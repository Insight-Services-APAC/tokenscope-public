// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { parseRepoRef as tsParseRepoRef } from '../../../shared/projects/repo-fingerprint'
import { parseRepoRef, readRepoFingerprint } from '../../../plugin/scripts/repo-fingerprint.mjs'
import { evaluateRules, globMatch, sanitizeRules } from '../../../plugin/scripts/work-rules.mjs'
import { isReadOnlyCommand } from '../../../plugin/scripts/work-detect.mjs'
import {
  getWorkSettings,
  readCachedRules,
  readSettingsCache,
  resolveCredential,
  writeSettingsCache,
} from '../../../plugin/scripts/work-client.mjs'
import {
  createToolEventFeed,
  deliverStrandedStretches,
  handleClaudeCalls,
  handleSessionEnd,
  handleToolEvent,
  loadState,
  saveState,
  statePath,
} from '../../../plugin/scripts/work-feed.mjs'
import { readIssuedAtMs, readToolCalls } from '../../../plugin/scripts/transcript-time.mjs'
import { runWorkDetectHook } from '../../../plugin/hooks/work-detect-hook.mjs'
import {
  handOffWorkEnd,
  runWorkEndHook,
  slimEndInput,
} from '../../../plugin/hooks/work-end-hook.mjs'
import { placementFacts, reportSessionInstance } from '../../../plugin/scripts/session-report.mjs'
import {
  BEARER,
  INSTANCE,
  OFF,
  ON,
  SESSION,
  bodies,
  gitRunner,
  makeDir,
  noGh,
  okFetch,
  writeCredential,
  writeSettings,
} from './helpers/work-harness'

const ENV = { TOKENSCOPE_BEARER_ENDPOINT: BEARER }
let dir: string
beforeEach(() => {
  dir = makeDir()
  writeCredential(dir)
  writeSettings(dir, 'claude-code', ON)
})
const base = (extra: Record<string, unknown>) => ({
  tool: 'claude-code',
  sessionId: SESSION,
  cwd: '/work/widgets',
  dir,
  env: ENV,
  runGh: noGh,
  ...extra,
})
const FP = parseRepoRef('git@github.com:Org/Widgets.git')!.fingerprint
const T = (s: string) => `2026-12-12T${s}.000Z`
const NOW = Date.parse(T('03:00:00'))

describe('the repo fingerprint mirror', () => {
  it.each([
    'git@github.com:Org/Widgets.git',
    'https://github.com/Org/Widgets',
    'https://user:pw@github.com:443/Org/Widgets.git',
    'ssh://git@github.com/org/widgets.git',
    'Org/Widgets',
    'github.com/Org/Widgets',
    'https://dev.azure.com/acme/proj/_git/repo',
    'https://gitlab.example.com/group/sub/name.git',
    'https://github.com/Org/Widgets/tree/main/src',
    'not a repo',
    '',
    null,
  ])('gives the same answer as shared/projects/repo-fingerprint.ts for %s', (input) => {
    expect(parseRepoRef(input as string)).toEqual(tsParseRepoRef(input as string))
  })

  it('ssh and https give one value', () => {
    expect(parseRepoRef('git@github.com:Org/Widgets.git')!.fingerprint).toBe(
      parseRepoRef('https://github.com/org/widgets')!.fingerprint,
    )
  })

  it('reads origin first, else the first remote, else nothing', () => {
    const run = (urls: Record<string, string>, names: string) => (_b: string, a: string[]) => {
      const args = a.slice(4).join(' ')
      if (args === 'remote') return names
      const m = /^config --get remote\.(.+)\.url$/.exec(args)
      if (m && urls[m[1]!]) return `${urls[m[1]!]}\n`
      throw new Error('no')
    }
    expect(
      readRepoFingerprint(
        '/w',
        run(
          { origin: 'git@github.com:Org/Widgets.git', up: 'git@github.com:Other/x.git' },
          'origin\nup\n',
        ) as never,
      ),
    ).toBe(FP)
    expect(
      readRepoFingerprint('/w', run({ up: 'git@github.com:Org/Widgets.git' }, 'up\n') as never),
    ).toBe(FP)
    expect(readRepoFingerprint('/w', run({}, '') as never)).toBeNull()
    for (const local of ['/Org/Widgets.git', 'Org/Widgets', 'file:///Org/Widgets.git', 'file://localhost/Org/Widgets.git', 'C:/Org/Widgets']) {
      expect(readRepoFingerprint('/w', run({ origin: local }, 'origin\n') as never), local).toBeNull()
    }
    for (const hosted of ['https://github.com/Org/Widgets.git', 'ssh://git@github.com/Org/Widgets', 'github.com:Org/Widgets']) {
      expect(readRepoFingerprint('/w', run({ origin: hosted }, 'origin\n') as never), hosted).toBe(FP)
    }
    expect(readRepoFingerprint('/w', run({ origin: 'git@g:Org/Widgets.git' }, 'origin\n') as never)).not.toBeNull()
    expect(readRepoFingerprint('', run({}, '') as never)).toBeNull()
  })
})

describe('organisation rules', () => {
  const rule = (
    field: string,
    match_type: string,
    pattern: string,
    activity = 'Design',
    use_case: string | null = null,
  ) => ({ field, match_type, pattern, activity, use_case })

  it('keeps only well-formed rules, at most 200', () => {
    const many = Array.from({ length: 250 }, (_, i) => rule('path', 'prefix', `p${i}/`))
    expect(sanitizeRules(many)).toHaveLength(200)
    expect(
      sanitizeRules([
        rule('regex', 'exact', 'x'),
        rule('path', 'regex', 'x'),
        rule('path', 'exact', ''),
        rule('path', 'exact', 'x'.repeat(201)),
        { field: 'path', match_type: 'exact', pattern: 'a' },
        rule('command', 'prefix', 'make deploy', 'Release', 'deploy'),
        null,
      ]),
    ).toEqual([rule('command', 'prefix', 'make deploy', 'Release', 'deploy')])
    expect(sanitizeRules(undefined)).toEqual([])
  })

  it('matches exact, prefix and glob; ** crosses a slash, * does not, in a path', () => {
    expect(globMatch('migrations/**', 'migrations/0001.sql', { pathLike: true })).toBe(true)
    expect(globMatch('migrations/**', 'migrations/a/b/c.sql', { pathLike: true })).toBe(true)
    expect(globMatch('migrations/**', 'src/migrations/x.sql', { pathLike: true })).toBe(false)
    expect(globMatch('**/migrations/**', 'src/migrations/x.sql', { pathLike: true })).toBe(true)
    expect(globMatch('**/x.ts', 'x.ts', { pathLike: true })).toBe(true)
    expect(globMatch('**/migrations/**', 'migrations/x.sql', { pathLike: true })).toBe(true)
    expect(globMatch('**/migrations/**', 'src/notmigrations/001.sql', { pathLike: true })).toBe(false)
    expect(globMatch('src/**/x.ts', 'src/a/b/x.ts', { pathLike: true })).toBe(true)
    expect(globMatch('src/**/x.ts', 'src/x.ts', { pathLike: true })).toBe(true)
    expect(globMatch('src/**/x.ts', 'src/ax.ts', { pathLike: true })).toBe(false)
    expect(globMatch('src/*.ts', 'src/a.ts', { pathLike: true })).toBe(true)
    expect(globMatch('src/*.ts', 'src/a/b.ts', { pathLike: true })).toBe(false)
    expect(globMatch('src/?.ts', 'src/a.ts', { pathLike: true })).toBe(true)
    expect(globMatch('src/?.ts', 'src/ab.ts', { pathLike: true })).toBe(false)
    expect(globMatch('feat/*', 'feat/a/b')).toBe(true)
    expect(globMatch('a(b)[c]+', 'a(b)[c]+')).toBe(true)
  })

  it('first match wins, in the organisation order', () => {
    const rules = [
      rule('path', 'glob', 'docs/**', 'Design'),
      rule('path', 'prefix', 'docs/', 'Review'),
    ]
    expect(evaluateRules(rules, { path: 'docs/a.md' })).toEqual({
      activity: 'Design',
      useCase: null,
    })
    expect(evaluateRules([...rules].reverse(), { path: 'docs/a.md' })).toEqual({
      activity: 'Review',
      useCase: null,
    })
    expect(evaluateRules(rules, { path: 'src/a.ts' })).toBeNull()
    expect(evaluateRules([], { path: 'docs/a.md' })).toBeNull()
  })

  it('reads each field: tool (any case), command segments, branch, commit', () => {
    expect(evaluateRules([rule('tool', 'exact', 'edit')], { tool: 'Edit' })).toMatchObject({
      activity: 'Design',
    })
    expect(
      evaluateRules([rule('command', 'prefix', 'make deploy')], {
        commands: ['cd x', 'make deploy prod'],
      }),
    ).toMatchObject({ activity: 'Design' })
    expect(
      evaluateRules([rule('branch', 'glob', 'release/*')], { branch: 'release/1.2' }),
    ).toMatchObject({ activity: 'Design' })
    expect(
      evaluateRules([rule('commit', 'prefix', 'chore(release)')], {
        commit: 'chore(release): 1.2',
      }),
    ).toMatchObject({ activity: 'Design' })
    expect(evaluateRules([rule('commit', 'prefix', 'chore')], { commit: null })).toBeNull()
  })

  it('a pattern built to make a regular expression crawl finishes at once', () => {
    const t0 = Date.now()
    expect(globMatch(`${'*a'.repeat(90)}b`, 'a'.repeat(400))).toBe(false)
    expect(Date.now() - t0).toBeLessThan(500)
  })

  it('is used before the defaults when an edit matches, and the defaults answer when none does', async () => {
    writeSettingsCache(
      dir,
      'claude-code',
      { assistant: OFF, detection: ON, rules: [rule('path', 'glob', 'docs/**', 'Design')] },
      INSTANCE,
    )
    const git = gitRunner({ branch: 'feat/1566-x' })
    const a = okFetch()
    await handleToolEvent(
      base({
        kind: 'edit',
        toolName: 'Edit',
        path: '/work/widgets/docs/a.md',
        fetchImpl: a.fetchImpl,
        run: git.run,
      }),
    )
    expect(bodies(a.calls)[0]).toMatchObject({ activity: 'Design', work_item: 'widgets#1566' })
    expect(bodies(a.calls)[0].use_case).toBeUndefined()
    const b = okFetch()
    await handleToolEvent(
      base({
        sessionId: '9a1e0000-0000-4000-8000-0000000000ab',
        kind: 'edit',
        toolName: 'Edit',
        path: '/work/widgets/src/a.ts',
        fetchImpl: b.fetchImpl,
        run: git.run,
      }),
    )
    expect(bodies(b.calls)[0]).toMatchObject({ activity: 'Development', use_case: 'new feature' })
  })

  it('a command rule beats the default test rule', async () => {
    writeSettingsCache(
      dir,
      'claude-code',
      {
        assistant: OFF,
        detection: ON,
        rules: [rule('command', 'prefix', 'npm test', 'Coordination')],
      },
      INSTANCE,
    )
    const { fetchImpl, calls } = okFetch()
    await handleToolEvent(
      base({
        kind: 'command',
        toolName: 'Bash',
        command: 'npm test',
        fetchImpl,
        run: gitRunner({ branch: 'feat/1566-x' }).run,
      }),
    )
    expect(bodies(calls)[0]).toMatchObject({ activity: 'Coordination' })
  })

  it('the cache keeps rules when a later answer has none, and a server without rules is no rules', async () => {
    writeSettingsCache(
      dir,
      'claude-code',
      { assistant: OFF, detection: ON, rules: [rule('path', 'exact', 'a', 'Design')] },
      INSTANCE,
    )
    writeSettingsCache(dir, 'claude-code', { assistant: OFF, detection: ON }, INSTANCE)
    expect(readCachedRules(dir, 'claude-code')).toHaveLength(1)
    expect(readSettingsCache(dir, 'claude-code')?.detection.effective).toBe(true)
    const cred = resolveCredential({ tool: 'claude-code', dir, env: ENV })
    const old = okFetch({ assistant: OFF, detection: ON })
    const r = await getWorkSettings({ cred, fetchImpl: old.fetchImpl })
    expect(r.ok && 'rules' in r.settings).toBe(false)
    const fresh = okFetch({
      assistant: OFF,
      detection: ON,
      on_from: 5,
      rules: [rule('path', 'exact', 'b', 'Design'), { field: 'x' }],
    })
    const r2 = await getWorkSettings({ cred, fetchImpl: fresh.fetchImpl })
    expect(r2.ok && r2.settings.rules).toEqual([rule('path', 'exact', 'b', 'Design')])
  })
})

describe('read-only commands', () => {
  it.each([
    'ls -la',
    'git diff origin/main...HEAD',
    'git log --oneline | head -5',
    'grep -rn foo src 2>&1',
    'rg foo && git status',
    'cat a.txt 2>/dev/null',
    'gh pr view 5',
    'nl -ba src/a.ts | sed -n 10,40p',
    "sed -E 's/a/b/' x",
    'git -C /repo show HEAD~1 | head',
    'git -c core.pager=cat diff',
    'find . -name "*.ts" | xargs grep -n foo',
    'for f in a b; do echo $f; done',
    'if [ -f x ]; then cat x; else echo none; fi',
    'command -v psql',
    'node --version',
    'git branch --show-current',
  ])('%s reads', (c) => expect(isReadOnlyCommand(c)).toBe(true))
  it.each([
    'npm install',
    'git commit -m x',
    'grep foo > out.txt',
    'find . -name x -delete',
    'ls && rm a',
    'cat a | tee b',
    'git diff && npm test',
    'sed -i s/a/b/ x',
    'sed -Ei s/a/b/ x',
    'sed --in-place s/a/b/ x',
    'for f in a b; do rm $f; done',
    'if [ -f x ]; then npm test; fi',
    'command npm install',
    'node -e "1"',
    'git -C /repo push',
    'xargs rm',
    '',
  ])('%s does not', (c) => expect(isReadOnlyCommand(c)).toBe(false))
})

describe('where a stretch starts', () => {
  const line = (o: unknown) => `${JSON.stringify(o)}\n`
  const assistant = (id: string, ts: string) =>
    line({
      type: 'assistant',
      timestamp: ts,
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'ok' },
          { type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    })

  it('reads the issuing message time from the transcript tail', () => {
    const d = makeDir()
    const file = join(d, 't.jsonl')
    writeFileSync(
      file,
      assistant('toolu_A', T('01:00:00')) +
        line({
          type: 'user',
          timestamp: T('01:00:05'),
          message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_A' }] },
        }) +
        assistant('toolu_B', T('01:01:00')),
    )
    expect(readIssuedAtMs(file, 'toolu_A', NOW)).toBe(Date.parse(T('01:00:00')))
    expect(readIssuedAtMs(file, 'toolu_B', NOW)).toBe(Date.parse(T('01:01:00')))
  })

  it('is null when it cannot be known: no such call, a relative or missing path, a bad id, a future time', () => {
    const d = makeDir()
    const file = join(d, 't.jsonl')
    writeFileSync(
      file,
      assistant('toolu_A', T('01:00:00')) + 'not json\n' + assistant('toolu_F', T('23:00:00')),
    )
    expect(readIssuedAtMs(file, 'toolu_Z', NOW)).toBeNull()
    expect(readIssuedAtMs('t.jsonl', 'toolu_A', NOW)).toBeNull()
    expect(readIssuedAtMs(join(d, 'missing.jsonl'), 'toolu_A', NOW)).toBeNull()
    expect(readIssuedAtMs(file, 'a b', NOW)).toBeNull()
    expect(readIssuedAtMs(file, 'toolu_F', NOW)).toBeNull()
    expect(readIssuedAtMs(d, 'toolu_A', NOW)).toBeNull()
  })

  it('reads only the tail of a long transcript and skips the cut line', () => {
    const d = makeDir()
    const file = join(d, 'long.jsonl')
    writeFileSync(
      file,
      assistant('toolu_OLD', T('00:10:00')) +
        line({ type: 'user', pad: 'x'.repeat(300_000) }) +
        assistant('toolu_NEW', T('02:00:00')),
    )
    expect(readIssuedAtMs(file, 'toolu_NEW', NOW)).toBe(Date.parse(T('02:00:00')))
    expect(readIssuedAtMs(file, 'toolu_OLD', NOW)).toBeNull()
  })

  it('the hook sends the stretch from the issuing message, not from now', async () => {
    const d = makeDir()
    const file = join(d, 't.jsonl')
    writeFileSync(file, assistant('toolu_A', T('01:00:00')))
    const stdin = Readable.from([
      JSON.stringify({
        session_id: SESSION,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        cwd: '/work/widgets',
        transcript_path: file,
        tool_use_id: 'toolu_A',
      }),
    ]) as Readable & { isTTY?: boolean }
    stdin.isTTY = false
    const { fetchImpl, calls } = okFetch()
    await runWorkDetectHook({
      dir,
      env: ENV,
      stdin,
      fetchImpl,
      run: gitRunner({ branch: 'feat/1566-x' }).run,
      runGh: noGh,
    })
    expect(bodies(calls)[0]).toMatchObject({ activity: 'Testing', from: T('01:00:00') })
  })

  it('falls back to now when the transcript says nothing, and never sends a stretch at or before the last one, since the server keeps one per (session, from)', async () => {
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:30:00'),
        now: NOW,
        fetchImpl,
        run: git.run,
      }),
    )
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'gh pr review 1',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl,
        run: git.run,
      }),
    )
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: 'garbage',
        now: NOW,
        fetchImpl,
        run: git.run,
      }),
    )
    const froms = bodies(calls).map((b: { from: string }) => b.from)
    expect(froms[0]).toBe(T('01:30:00'))
    expect(Date.parse(froms[1]!)).toBe(Date.parse(T('01:30:00')) + 1)
    expect(Date.parse(froms[2]!)).toBeGreaterThan(Date.parse(froms[1]!))
  })

  it("classifies a read-only command when an organisation rule names it, and leaves it alone when none does", async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const quiet = okFetch()
    await handleToolEvent(base({ kind: 'command', command: 'git diff origin/main', now: NOW, fetchImpl: quiet.fetchImpl, run: git.run, orgRules: [] }))
    expect(bodies(quiet.calls)).toEqual([])
    const ruled = okFetch()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'git diff origin/main',
        now: NOW,
        fetchImpl: ruled.fetchImpl,
        run: git.run,
        orgRules: [{ field: 'command', match_type: 'prefix', pattern: 'git diff', activity: 'Review', use_case: null }],
      }),
    )
    expect(bodies(ruled.calls).map((b: { activity: string }) => b.activity)).toEqual(['Review'])
  })

  it('a CI log is Support even though reading it changes nothing; a Review-only read stays a read', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const logs = okFetch()
    await handleToolEvent(base({ kind: 'command', command: 'gh run view 123 --log-failed', now: NOW, fetchImpl: logs.fetchImpl, run: git.run }))
    expect(bodies(logs.calls).map((b: { activity: string }) => b.activity)).toEqual(['Support and operations'])
    const diff = okFetch()
    const other = '9a1e0000-0000-4000-8000-0000000000d1'
    await handleToolEvent(base({ sessionId: other, kind: 'command', command: 'gh pr diff 3', now: NOW, fetchImpl: diff.fetchImpl, run: git.run }))
    expect(diff.calls).toHaveLength(0)
  })

  it('an organisation rule on a branch sees the branch for a read-only command', async () => {
    const git = gitRunner({ branch: 'release/2.1' })
    const ruled = okFetch()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'git log --oneline',
        now: NOW,
        fetchImpl: ruled.fetchImpl,
        run: git.run,
        orgRules: [{ field: 'branch', match_type: 'glob', pattern: 'release/*', activity: 'Release', use_case: null }],
      }),
    )
    expect(bodies(ruled.calls).map((b: { activity: string }) => b.activity)).toEqual(['Release'])
  })

  it('an edit outside the session folder is no source work; one inside a subfolder is', async () => {
    const git = gitRunner({ branch: 'main' })
    const out = okFetch()
    await handleToolEvent(base({ kind: 'edit', toolName: 'Write', path: '/work/notes/today.md', now: NOW, fetchImpl: out.fetchImpl, run: git.run }))
    expect(out.calls).toHaveLength(0)
    const inside = okFetch()
    await handleToolEvent(base({ kind: 'edit', toolName: 'Edit', path: '/work/widgets/src/deep/a.ts', now: NOW, fetchImpl: inside.fetchImpl, run: git.run }))
    expect(bodies(inside.calls).map((b: { activity: string }) => b.activity)).toEqual(['Development'])
  })

  it('a relative path that climbs out of the folder is outside it too', async () => {
    const git = gitRunner({ branch: 'main' })
    const out = okFetch()
    await handleToolEvent(base({ kind: 'edit', toolName: 'Edit', path: 'src/../../notes.md', now: NOW, fetchImpl: out.fetchImpl, run: git.run }))
    expect(out.calls).toHaveLength(0)
  })

  it('another tool after a label ends it, as an unmatched step does', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const out = okFetch()
    const ev = (extra: Record<string, unknown>) => handleToolEvent(base({ now: NOW, fetchImpl: out.fetchImpl, run: git.run, ...extra }))
    await ev({ kind: 'edit', toolName: 'Edit', path: '/work/widgets/src/a.ts' })
    await ev({ kind: 'command', command: 'npm test' })
    await ev({ kind: 'other', toolName: 'web_fetch' })
    expect(bodies(out.calls).map((b: { activity: string | null }) => b.activity)).toEqual(['Development', 'Testing', null])
  })

  it('an organisation path rule classifies a read, matched relative to the session folder', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const out = okFetch()
    await handleToolEvent(
      base({
        kind: 'read',
        toolName: 'Read',
        path: '/work/widgets/docs/guide.md',
        now: NOW,
        fetchImpl: out.fetchImpl,
        run: git.run,
        orgRules: [{ field: 'path', match_type: 'glob', pattern: 'docs/**', activity: 'Documentation', use_case: null }],
      }),
    )
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Documentation'])
  })

  it('no organisation path rule matches a read or an edit outside the session folder', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const out = okFetch()
    const anyMd = [{ field: 'path', match_type: 'glob', pattern: '**/*.md', activity: 'Documentation', use_case: null }]
    const ev = (extra: Record<string, unknown>) => handleToolEvent(base({ now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: anyMd, ...extra }))
    await ev({ kind: 'read', toolName: 'Read', path: '/work/notes/today.md' })
    await ev({ kind: 'read', toolName: 'Read', path: '../notes/today.md' })
    await ev({ kind: 'edit', toolName: 'Write', path: '/work/notes/today.md' })
    expect(out.calls).toHaveLength(0)
    await ev({ kind: 'read', toolName: 'Read', path: '/work/widgets/README.md' })
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Documentation'])
  })

  it('an organisation command rule sees the quoted part of a read-only command', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const out = okFetch()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'git log --grep "hotfix"',
        now: NOW,
        fetchImpl: out.fetchImpl,
        run: git.run,
        orgRules: [{ field: 'command', match_type: 'glob', pattern: '*hotfix*', activity: 'Support and operations', use_case: null }],
      }),
    )
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Support and operations'])
  })

  it('only a real test run is held as part of a review; an organisation rule naming Testing is sent', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const out = okFetch()
    await handleToolEvent(base({ kind: 'read', toolName: 'Read', path: '/work/widgets/a.ts', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: [] }))
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'make verify',
        now: NOW,
        fetchImpl: out.fetchImpl,
        run: git.run,
        orgRules: [{ field: 'command', match_type: 'prefix', pattern: 'make verify', activity: 'Testing', use_case: null }],
      }),
    )
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Testing'])
  })

  it('an organisation rule on a built-in test command is sent with its use case, not held', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const out = okFetch()
    const orgRules = [{ field: 'command', match_type: 'prefix', pattern: 'npm test', activity: 'Testing', use_case: 'Regression' }]
    await handleToolEvent(base({ kind: 'read', toolName: 'Read', path: '/work/widgets/a.ts', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules }))
    await handleToolEvent(base({ kind: 'command', command: 'npm test', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules }))
    expect(bodies(out.calls).map((b: { activity: string; use_case?: string }) => [b.activity, b.use_case])).toEqual([['Testing', 'Regression']])
  })

  it('an organisation commit rule on a commit run with the tests is sent, not held', async () => {
    const git = gitRunner({ branch: 'feat/1566-x', subject: 'docs: guide' })
    const out = okFetch()
    const orgRules = [{ field: 'commit', match_type: 'prefix', pattern: 'docs:', activity: 'Documentation', use_case: null }]
    await handleToolEvent(base({ kind: 'read', toolName: 'Read', path: '/work/widgets/a.ts', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules }))
    const r = await handleToolEvent(base({ kind: 'command', command: 'git commit -m "docs: guide" && npm test', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules }))
    expect(r.reason).not.toBe('part-of-review')
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Documentation'])
  })

  it('a review read (gh pr diff) opens no stretch but makes the next commit on its item Rework', async () => {
    const git = gitRunner({ branch: 'feat/1566-x', subject: 'fix: finding' })
    const out = okFetch()
    const r = await handleToolEvent(base({ kind: 'command', toolName: 'Bash', command: 'gh pr diff 3', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: [] }))
    expect(r.reason).toBe('not-a-stretch')
    expect(out.calls).toHaveLength(0)
    await handleToolEvent(base({ kind: 'command', toolName: 'Bash', command: 'git commit -m "fix: finding"', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: [] }))
    expect(bodies(out.calls).map((b: { activity: string; work_item?: string }) => [b.activity, b.work_item])).toEqual([['Rework', 'widgets#1566']])
  })

  it('without an organisation rule, a built-in test run after reading is still held', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const out = okFetch()
    await handleToolEvent(base({ kind: 'read', toolName: 'Read', path: '/work/widgets/a.ts', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: [] }))
    const r = await handleToolEvent(base({ kind: 'command', command: 'npm test', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: [] }))
    expect(r.reason).toBe('part-of-review')
    expect(out.calls).toHaveLength(0)
  })
})

describe('the outbox', () => {
  const reply = (status: number, body: unknown = { applied: true }) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const scripted = (...answers: Array<Response | Error>) => {
    const calls: Array<{ body: Record<string, unknown> }> = []
    const fetchImpl = (async (_u: string, init: { body: string }) => {
      calls.push({ body: JSON.parse(init.body) })
      const a = answers.shift() ?? reply(200)
      if (a instanceof Error) throw a
      return a
    }) as unknown as typeof fetch
    return { fetchImpl, calls }
  }
  const git = () => gitRunner({ branch: 'feat/1566-x' })

  it('keeps what the server could not take, with its own from, and sends it once with the next turn', async () => {
    const down = scripted(new Error('down'))
    const g = git()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl: down.fetchImpl,
        run: g.run,
      }),
    )
    expect(loadState(dir, SESSION).outbox).toHaveLength(1)
    const up = scripted()
    const r = await handleToolEvent(
      base({
        kind: 'command',
        command: 'gh pr review 1',
        from: T('01:05:00'),
        now: NOW + 120_000,
        fetchImpl: up.fetchImpl,
        run: g.run,
      }),
    )
    expect(r.sent).toBe(true)
    expect(up.calls.map((c) => [c.body.activity, c.body.from])).toEqual([
      ['Testing', T('01:00:00')],
      ['Review', T('01:05:00')],
    ])
    expect(loadState(dir, SESSION).outbox).toEqual([])
    const again = scripted()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'gh pr review 1',
        now: NOW + 240_000,
        fetchImpl: again.fetchImpl,
        run: g.run,
      }),
    )
    expect(again.calls).toHaveLength(0)
  })

  it('keeps a clear the server could not take and sends it in order, so the label before it still ends', async () => {
    const g = git()
    const ok = scripted()
    await handleToolEvent(base({ kind: 'command', command: 'npm test', from: T('01:00:00'), now: NOW, fetchImpl: ok.fetchImpl, run: g.run }))
    const down = scripted(new Error('down'))
    await handleToolEvent(base({ kind: 'command', command: 'node x.mjs', from: T('01:01:00'), now: NOW + 60_000, fetchImpl: down.fetchImpl, run: g.run }))
    expect(loadState(dir, SESSION).outbox).toEqual([expect.objectContaining({ activity: null, from: T('01:01:00') })])
    const up = scripted()
    await handleToolEvent(base({ kind: 'command', command: 'gh pr review 1', from: T('01:05:00'), now: NOW + 240_000, fetchImpl: up.fetchImpl, run: g.run }))
    expect(up.calls.map((c) => [c.body.activity, c.body.from])).toEqual([
      [null, T('01:01:00')],
      ['Review', T('01:05:00')],
    ])
  })

  it('waits out the hold, then sends', async () => {
    const down = scripted(new Error('down'))
    const g = git()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl: down.fetchImpl,
        run: g.run,
      }),
    )
    const early = scripted()
    const r = await handleToolEvent(
      base({
        kind: 'command',
        command: 'ls',
        now: NOW + 5_000,
        fetchImpl: early.fetchImpl,
        run: g.run,
      }),
    )
    expect(r.reason).toBe('holding')
    expect(early.calls).toHaveLength(0)
  })

  it('drops a stretch the server says is too late and goes on with the next', async () => {
    const answers = scripted(
      reply(400, { detail: 'from is more than 24 hours in the past' }),
      reply(200),
    )
    const g = git()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl: answers.fetchImpl,
        run: g.run,
      }),
    )
    expect(loadState(dir, SESSION).outbox).toEqual([])
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'gh pr review 1',
        from: T('01:10:00'),
        now: NOW,
        fetchImpl: answers.fetchImpl,
        run: g.run,
      }),
    )
    expect(answers.calls.map((c) => c.body.activity)).toEqual(['Testing', 'Review'])
  })

  it('keeps the stretches in order when an early one fails again', async () => {
    const down = scripted(new Error('a'))
    const g = git()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl: down.fetchImpl,
        run: g.run,
      }),
    )
    const still = scripted(reply(503))
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'gh pr review 1',
        from: T('01:05:00'),
        now: NOW + 120_000,
        fetchImpl: still.fetchImpl,
        run: g.run,
      }),
    )
    expect(still.calls).toHaveLength(1)
    expect(still.calls[0]!.body.activity).toBe('Testing')
    expect(loadState(dir, SESSION).outbox.map((e: { activity: string }) => e.activity)).toEqual([
      'Testing',
      'Review',
    ])
  })

  it('never keeps more than 20', async () => {
    const down = scripted(...Array.from({ length: 5 }, () => new Error('down')))
    const g = git()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl: down.fetchImpl,
        run: g.run,
      }),
    )
    const state = loadState(dir, SESSION)
    expect(state.outbox.length).toBeLessThanOrEqual(20)
  })

  it('a reply that stops detection empties it and keeps the last stored key', async () => {
    const down = scripted(new Error('down'))
    const g = git()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl: down.fetchImpl,
        run: g.run,
      }),
    )
    const off = okFetch({ applied: false, reason: 'opted-out' })
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'gh pr review 1',
        from: T('01:05:00'),
        now: NOW + 120_000,
        fetchImpl: off.fetchImpl,
        run: g.run,
      }),
    )
    const s = loadState(dir, SESSION)
    expect(s.outbox).toEqual([])
    expect(s.engine.stop).toBe('off')
    expect(off.calls).toHaveLength(1)
  })

  it('sends only the payload fields', async () => {
    const { fetchImpl, calls } = okFetch()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl,
        run: git().run,
        prompt: 'secret',
        content: 'body',
      }),
    )
    expect(Object.keys(bodies(calls)[0]).sort()).toEqual([
      'activity',
      'from',
      'repo',
      'session_id',
      'source',
      'use_case',
      'work_item',
    ])
  })

  it('sends no repo when there is no remote', async () => {
    const { fetchImpl, calls } = okFetch()
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        now: NOW,
        fetchImpl,
        run: gitRunner({ branch: 'feat/1566-x', remote: null }).run,
      }),
    )
    expect(bodies(calls)[0].repo).toBeUndefined()
  })
})

describe('the end of a session', () => {
  const g = () => gitRunner({ branch: 'feat/1566-x' })
  const read = (from: string, extra: Record<string, unknown> = {}) =>
    base({ kind: 'read', toolName: 'Read', from, now: NOW, ...extra })
  const end = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) =>
    handleSessionEnd(base({ now: NOW + 60_000, fetchImpl, run: g().run, ...extra }))

  it('a session that only read and searched is one Review stretch from its first call', async () => {
    const { fetchImpl, calls } = okFetch()
    await handleToolEvent(read(T('01:00:00')))
    await handleToolEvent(read(T('01:01:00')))
    await handleToolEvent(
      base({
        kind: 'command',
        toolName: 'Bash',
        command: 'git log --oneline | head',
        from: T('01:02:00'),
        now: NOW,
        fetchImpl,
        run: g().run,
      }),
    )
    expect(calls).toHaveLength(0)
    expect(calls).toHaveLength(0)
    const r = await end(fetchImpl)
    expect(r.sent).toBe(true)
    expect(bodies(calls)).toEqual([
      {
        session_id: SESSION,
        activity: 'Review',
        source: 'detection',
        work_item: 'widgets#1566',
        repo: FP,
        from: T('01:00:00'),
      },
    ])
    const again = okFetch()
    await end(again.fetchImpl)
    expect(again.calls).toHaveLength(0)
  })

  it('a test run inside a session that has only read is part of the review; after an edit it is Testing', async () => {
    const testAt = (sessionId: string, at: string, fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) =>
      handleToolEvent(base({ sessionId, kind: 'command', toolName: 'bash', command: 'npx vitest run a.test.ts', from: at, now: NOW, fetchImpl, run: g().run, ...extra }))
    const reviewing = '9a1e0000-0000-4000-8000-0000000000c3'
    const r = okFetch()
    await handleToolEvent(read(T('01:00:00'), { sessionId: reviewing }))
    expect((await testAt(reviewing, T('01:01:00'), r.fetchImpl)).reason).toBe('part-of-review')
    await testAt(reviewing, T('01:02:00'), r.fetchImpl)
    await handleSessionEnd(base({ sessionId: reviewing, now: NOW + 60_000, fetchImpl: r.fetchImpl, run: g().run }))
    expect(bodies(r.calls).map((b) => [b.activity, b.from])).toEqual([['Review', T('01:00:00')]])

    const claudeReading = '9a1e0000-0000-4000-8000-0000000000c4'
    const c = okFetch()
    const tx = join(makeDir(), 't.jsonl')
    writeFileSync(
      tx,
      [
        { type: 'assistant', timestamp: T('01:00:00'), message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/work/widgets/a.md' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1' }] } },
        { type: 'assistant', timestamp: T('01:01:00'), message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npx vitest run a.test.ts' } }] } },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n',
    )
    const viaHook = await handleClaudeCalls(
      base({ sessionId: claudeReading, transcriptPath: tx, readCalls: readToolCalls, current: { id: 'b1', kind: 'command', toolName: 'Bash', command: 'npx vitest run a.test.ts', failed: false }, now: NOW, fetchImpl: c.fetchImpl, run: g().run }),
    )
    expect(viaHook.reason).toBe('part-of-review')
    expect(c.calls).toHaveLength(0)

    const building = '9a1e0000-0000-4000-8000-0000000000c5'
    const b = okFetch()
    await handleToolEvent(read(T('01:00:00'), { sessionId: building }))
    await handleToolEvent(base({ sessionId: building, kind: 'edit', toolName: 'Edit', path: '/work/widgets/a.ts', from: T('01:01:00'), now: NOW, fetchImpl: b.fetchImpl, run: g().run }))
    await testAt(building, T('01:02:00'), b.fetchImpl)
    expect(bodies(b.calls).map((x) => x.activity)).toEqual(['Development', 'Testing'])

    const fresh = '9a1e0000-0000-4000-8000-0000000000c6'
    const f = okFetch()
    await testAt(fresh, T('01:01:00'), f.fetchImpl)
    expect(bodies(f.calls).map((x) => x.activity)).toEqual(['Testing'])

    const mixed = '9a1e0000-0000-4000-8000-0000000000c7'
    const m = okFetch()
    await handleToolEvent(read(T('01:00:00'), { sessionId: mixed }))
    await handleToolEvent(base({ sessionId: mixed, kind: 'command', toolName: 'bash', command: 'node scripts/x.mjs', from: T('01:00:30'), now: NOW, fetchImpl: m.fetchImpl, run: g().run }))
    await testAt(mixed, T('01:01:00'), m.fetchImpl)
    expect(bodies(m.calls).map((x) => x.activity)).toEqual(['Testing'])
  })

  it('reading stays Review through a command that matches no rule, but not once such commands outnumber the reads', async () => {
    const cmdAt = (sessionId: string, at: string, fetchImpl: typeof fetch) =>
      handleToolEvent(base({ sessionId, kind: 'command', toolName: 'bash', command: 'node scripts/x.mjs', from: at, now: NOW, fetchImpl, run: g().run }))
    const odd = '9a1e0000-0000-4000-8000-0000000000c1'
    const one = okFetch()
    await handleToolEvent(read(T('01:00:00'), { sessionId: odd }))
    await cmdAt(odd, T('01:01:00'), one.fetchImpl)
    expect(one.calls).toHaveLength(0)
    await handleSessionEnd(base({ sessionId: odd, now: NOW + 60_000, fetchImpl: one.fetchImpl, run: g().run }))
    expect(bodies(one.calls).map((b) => [b.activity, b.from])).toEqual([['Review', T('01:00:00')]])

    const busy = '9a1e0000-0000-4000-8000-0000000000c2'
    const two = okFetch()
    await handleToolEvent(read(T('01:00:00'), { sessionId: busy }))
    await cmdAt(busy, T('01:01:00'), two.fetchImpl)
    await cmdAt(busy, T('01:02:00'), two.fetchImpl)
    await handleSessionEnd(base({ sessionId: busy, now: NOW + 60_000, fetchImpl: two.fetchImpl, run: g().run }))
    expect(two.calls).toHaveLength(0)
  })

  it('work that starts by reading is never Review: an edit, another tool or a sent stretch rules it out', async () => {
    for (const [i, ev] of [
      { kind: 'edit', toolName: 'Edit', path: '/work/widgets/a.ts' },
      { kind: 'command', toolName: 'Bash', command: 'gh pr comment 3 --body-file b.md' },
      { kind: 'other', toolName: 'github-create_issue' },
    ].entries()) {
      const sid = `9a1e0000-0000-4000-8000-0000000000${(0xb0 + i).toString(16)}`
      const { fetchImpl, calls } = okFetch({ applied: true })
      await handleToolEvent(read(T('01:00:00'), { sessionId: sid }))
      await handleToolEvent(
        base({ sessionId: sid, from: T('01:01:00'), now: NOW, fetchImpl, run: g().run, ...ev }),
      )
      const before = calls.length
      await handleSessionEnd(base({ sessionId: sid, now: NOW + 60_000, fetchImpl, run: g().run }))
      expect(
        calls.filter((c) => JSON.parse(c.init.body ?? '{}').activity === 'Review'),
      ).toHaveLength(0)
      expect(calls.length).toBe(before)
    }
  })

  it('a session that was killed (no end) stays unclassified', async () => {
    const { calls } = okFetch()
    await handleToolEvent(read(T('01:00:00')))
    await handleToolEvent(read(T('01:01:00')))
    expect(calls).toHaveLength(0)
    expect(loadState(dir, SESSION).sess.sent).toBe(false)
  })

  it('sends nothing for a session with no recorded work, or when detection is off or the session was stopped', async () => {
    const none = okFetch()
    expect((await end(none.fetchImpl)).reason).toBe('no-state')
    expect(none.calls).toHaveLength(0)
    const stopped = okFetch({ applied: false, reason: 'overruled', current_source: 'person' })
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        now: NOW,
        fetchImpl: stopped.fetchImpl,
        run: g().run,
      }),
    )
    await handleToolEvent(read(T('01:00:00')))
    const e = await end(stopped.fetchImpl)
    expect(e.reason).toBe('stopped-overruled')
    expect(stopped.calls).toHaveLength(1)
    writeSettings(dir, 'claude-code', OFF)
    expect((await end(okFetch().fetchImpl)).reason).toBe('detection-off')
  })

  it('also sends what was held back, even inside the hold', async () => {
    const down = (async () => {
      throw new Error('down')
    }) as unknown as typeof fetch
    await handleToolEvent(
      base({
        kind: 'command',
        command: 'npm test',
        from: T('01:00:00'),
        now: NOW,
        fetchImpl: down,
        run: g().run,
      }),
    )
    const up = okFetch()
    const r = await end(up.fetchImpl, { now: NOW + 1_000 })
    expect(r.sent).toBe(true)
    expect(bodies(up.calls).map((b: { activity: string }) => b.activity)).toEqual(['Testing'])
  })

  it('the hook hands the end to a detached child with only ids, and a child run posts the Review', async () => {
    const spawned: Array<{ args: string[]; written: string; unref: boolean }> = []
    const spawnImpl = (_f: string, args: string[]) => {
      const rec = { args, written: '', unref: false }
      spawned.push(rec)
      const stdin = new EventEmitter() as EventEmitter & {
        end: (d: string, cb: () => void) => void
      }
      stdin.end = (d, cb) => {
        rec.written = d
        cb()
      }
      return Object.assign(new EventEmitter(), { stdin, unref: () => (rec.unref = true) })
    }
    const stdinOf = (o: unknown) =>
      Object.assign(Readable.from([JSON.stringify(o)]), { isTTY: false })
    const input = {
      session_id: SESSION,
      cwd: '/work/widgets',
      hook_event_name: 'SessionEnd',
      reason: 'other',
      transcript_path: '/t/x.jsonl',
    }
    expect(
      await handOffWorkEnd({
        dir,
        stdin: stdinOf(input),
        spawnImpl: spawnImpl as never,
        execPath: '/node',
        script: '/end.mjs',
      }),
    ).toEqual({ handed: true })
    expect(spawned[0]).toMatchObject({ args: ['/end.mjs', '--feed'], unref: true })
    expect(JSON.parse(spawned[0]!.written)).toEqual(slimEndInput(input))
    expect(Object.keys(JSON.parse(spawned[0]!.written)).sort()).toEqual([
      'cwd',
      'hook_event_name',
      'session_id',
      'transcript_path',
    ])
    writeSettings(dir, 'claude-code', OFF)
    expect(
      await handOffWorkEnd({ dir, stdin: stdinOf(input), spawnImpl: spawnImpl as never }),
    ).toEqual({ handed: false, reason: 'detection-off' })
    writeSettings(dir, 'claude-code', ON)
    const file = join(makeDir(), 't.jsonl')
    writeFileSync(file, tuse([['Read'], ['Grep'], ['Bash', 'git log']], '01:00:00'))
    const { fetchImpl, calls } = okFetch()
    expect(existsSync(statePath(dir, SESSION))).toBe(false)
    const r = await runWorkEndHook({
      dir,
      env: ENV,
      stdin: stdinOf({ session_id: SESSION, cwd: '/work/widgets', transcript_path: file }),
      fetchImpl,
      run: g().run,
      runGh: noGh,
    })
    expect(r).toMatchObject({ ran: true, sent: true })
    expect(bodies(calls)[0]).toMatchObject({ activity: 'Review', from: T('01:00:10') })
  })

  const tuse = (calls: string[][], at: string) =>
    calls
      .map(([name, command], i) =>
        JSON.stringify({
          type: 'assistant',
          timestamp: T(at.replace(/..$/, String(10 + i))),
          message: {
            content: [
              { type: 'tool_use', id: `toolu_${i}`, name, input: command ? { command } : {} },
            ],
          },
        }),
      )
      .join('\n') + '\n'

  it.each([
    ['an edit', [['Read'], ['Edit']]],
    ['a tool that is not a read', [['Read'], ['mcp__x__create_issue']]],
    ['no tool call at all', []],
  ])('a transcript with %s is not Review', async (_n, calls) => {
    const file = join(makeDir(), 't.jsonl')
    writeFileSync(file, tuse(calls as string[][], '01:00:00'))
    const f = okFetch()
    await runWorkEndHook({
      dir,
      env: ENV,
      stdin: Object.assign(
        Readable.from([JSON.stringify({ session_id: SESSION, cwd: '/w', transcript_path: file })]),
        { isTTY: false },
      ),
      fetchImpl: f.fetchImpl,
      run: g().run,
      runGh: noGh,
    })
    expect(bodies(f.calls).map((b: { activity: string | null }) => b.activity)).not.toContain('Review')
  })

  it('a transcript that reads only still gives no Review when a stretch was sent or an edit was accounted', async () => {
    const file = join(makeDir(), 't.jsonl')
    writeFileSync(file, tuse([['Read'], ['Bash', 'npm test']], '01:00:00'))
    const f = okFetch()
    await handleToolEvent(
      base({
        kind: 'command',
        toolName: 'Bash',
        command: 'npm test',
        now: NOW,
        fetchImpl: f.fetchImpl,
        run: g().run,
      }),
    )
    const before = f.calls.length
    await handleSessionEnd(
      base({
        now: NOW + 1000,
        fetchImpl: f.fetchImpl,
        run: g().run,
      }),
    )
    expect(f.calls.length).toBe(before)
  })

})

describe('the Copilot feed', () => {
  const msg = (timestamp: string, ids: string[]) => ({
    type: 'assistant.message',
    timestamp,
    data: { toolRequests: ids.map((toolCallId) => ({ toolCallId, name: 'bash' })) },
  })
  const start = (
    timestamp: string,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => ({
    type: 'tool.execution_start',
    timestamp,
    data: { toolCallId, toolName, arguments: args },
  })
  const done = (toolCallId: string) => ({
    type: 'tool.execution_complete',
    data: { toolCallId, success: true },
  })

  it('starts a stretch at the assistant message that asked for the tool, not at the tool start', async () => {
    const seen: Array<Record<string, unknown>> = []
    const feed = createToolEventFeed({
      tool: 'copilot-cli',
      dir,
      getSessionId: () => SESSION,
      getCwd: () => '/w',
      handler: async (a: Record<string, unknown>) => void seen.push(a),
    })
    feed.onEvent(msg(T('01:00:00'), ['c1', 'c2']))
    feed.onEvent(start(T('01:00:01'), 'c1', 'bash', { command: 'npm test' }))
    feed.onEvent(done('c1'))
    feed.onEvent(start(T('01:00:02'), 'c2', 'edit', { path: '/w/a.ts' }))
    feed.onEvent(done('c2'))
    feed.onEvent(start(T('01:09:00'), 'c9', 'bash', { command: 'ls' }))
    feed.onEvent(done('c9'))
    await feed.idle()
    expect(seen.map((s) => [s.kind, s.from, s.toolName])).toEqual([
      ['command', T('01:00:00'), 'bash'],
      ['edit', T('01:00:00'), 'edit'],
      ['command', T('01:00:00'), 'bash'],
    ])
  })

  it('a session that only viewed files ends as one Review stretch from its first message, once', async () => {
    const cdir = makeDir()
    writeCredential(cdir, 'copilot-cli')
    writeSettings(cdir, 'copilot-cli', ON)
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const feed = createToolEventFeed({
      tool: 'copilot-cli',
      dir: cdir,
      getSessionId: () => SESSION,
      getCwd: () => '/work/widgets',
      fetchImpl,
      handler: (a: Record<string, unknown>) =>
        handleToolEvent({ ...a, now: NOW, run: git.run, runGh: noGh } as never),
      ender: (a: Record<string, unknown>) =>
        handleSessionEnd({ ...a, now: NOW + 1000, run: git.run, runGh: noGh } as never),
    })
    feed.onEvent(msg(T('01:00:00'), ['v1', 'g1']))
    feed.onEvent(start(T('01:00:01'), 'v1', 'view', { path: '/work/widgets/a.ts' }))
    feed.onEvent(done('v1'))
    feed.onEvent(start(T('01:00:01'), 'g1', 'rg', { pattern: 'x' }))
    feed.onEvent(done('g1'))
    await feed.idle()
    expect(calls).toHaveLength(0)
    feed.onEvent({ type: 'session.shutdown', data: {} })
    await feed.end()
    await feed.end()
    expect(bodies(calls)).toEqual([
      {
        session_id: SESSION,
        activity: 'Review',
        source: 'detection',
        work_item: 'widgets#1566',
        repo: FP,
        from: T('01:00:00'),
      },
    ])
  })

  it('one that reads and then edits shows Development, not Review', async () => {
    const cdir = makeDir()
    writeCredential(cdir, 'copilot-cli')
    writeSettings(cdir, 'copilot-cli', ON)
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const feed = createToolEventFeed({
      tool: 'copilot-cli',
      dir: cdir,
      getSessionId: () => SESSION,
      getCwd: () => '/work/widgets',
      fetchImpl,
      handler: (a: Record<string, unknown>) =>
        handleToolEvent({ ...a, now: NOW, run: git.run, runGh: noGh } as never),
      ender: (a: Record<string, unknown>) =>
        handleSessionEnd({ ...a, now: NOW + 1000, run: git.run, runGh: noGh } as never),
    })
    feed.onEvent(msg(T('01:00:00'), ['v1']))
    feed.onEvent(start(T('01:00:01'), 'v1', 'view', { path: '/work/widgets/a.ts' }))
    feed.onEvent(done('v1'))
    feed.onEvent(msg(T('01:01:00'), ['e1']))
    feed.onEvent(start(T('01:01:01'), 'e1', 'edit', { path: '/work/widgets/a.ts' }))
    feed.onEvent(done('e1'))
    await feed.idle()
    await feed.end()
    expect(bodies(calls).map((b: { activity: string }) => b.activity)).toEqual(['Development'])
  })
})

describe('what a session reports about its placement', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')

  it('the facts are two hashes and nothing else', () => {
    const run = ((_b: string, a: string[]) => {
      if (a.slice(4).join(' ') === 'config --get remote.origin.url')
        return 'git@github.com:Org/Widgets.git\n'
      throw new Error('no')
    }) as never
    expect(placementFacts({ cwd: '/w', launchProject: 'Nightly-Job', run })).toEqual({
      repoFingerprint: FP,
      launchCodeHash: sha('Nightly-Job'),
    })
    expect(placementFacts({ cwd: '/w', launchProject: '  ', run })).toEqual({ repoFingerprint: FP })
    expect(placementFacts({ launchProject: '../etc; rm -rf' })).toEqual({})
    expect(placementFacts({})).toEqual({})
  })

  const reportWith = async (cache: Record<string, unknown> | null) => {
    const stateDir = makeDir()
    writeFileSync(
      join(stateDir, 'oauth-access.claude-code.json'),
      JSON.stringify({ access_token: 'tok', bearer_endpoint: BEARER }),
    )
    if (cache) writeFileSync(join(stateDir, 'work-settings.claude-code.json'), JSON.stringify(cache))
    let body: unknown
    const fetchImpl = (async (_u: string, init: { body: string }) => {
      body = JSON.parse(init.body)
      return { ok: true, status: 204 }
    }) as never
    const run = ((_b: string, a: string[]) => {
      if (a.slice(4).join(' ') === 'config --get remote.origin.url')
        return 'https://github.com/Org/Widgets.git\n'
      throw new Error('no')
    }) as never
    await reportSessionInstance({
      sessionId: SESSION,
      env: ENV,
      stateDir,
      fetchImpl,
      cwd: '/w',
      launchProject: 'Nightly-Job',
      run,
    })
    return body
  }
  const switches = (orgOn: boolean, optedOut = false) => ({
    checkedAt: new Date().toISOString(),
    assistant: { org_on: true, opted_out: false, effective: true },
    detection: { org_on: orgOn, opted_out: optedOut, effective: orgOn && !optedOut },
  })

  it('rides on the claude-sessions report while the organisation switch is on, opted out or not', async () => {
    const both = { claudeSessionId: SESSION, repoFingerprint: FP, launchCodeHash: sha('Nightly-Job') }
    expect(await reportWith(switches(true))).toEqual(both)
    expect(await reportWith(switches(true, true))).toEqual(both)
  })

  it('sends neither hash while the switch is off or nothing has been heard from the server', async () => {
    expect(await reportWith(switches(false))).toEqual({ claudeSessionId: SESSION })
    expect(await reportWith(null)).toEqual({ claudeSessionId: SESSION })
  })
})

describe('launch and repository on Copilot usage', () => {
  it('batches carry repo.fingerprint and tokenscope.launch_code_hash as resource attributes', async () => {
    const { buildBatches } = await import('../../../plugin/scripts/copilot-usage.mjs')
    const entry = {
      r: { timeUnixNano: '1', attributes: [] },
      h: null,
      o: null,
      a: null,
      s: 'cli',
      f: FP,
      l: 'ab'.repeat(32),
    }
    const [b] = buildBatches([entry], INSTANCE)
    const attrs = Object.fromEntries(
      b!.payload.resourceLogs[0]!.resource.attributes.map(
        (kv: { key: string; value: { stringValue: string } }) => [kv.key, kv.value.stringValue],
      ),
    )
    expect(attrs['repo.fingerprint']).toBe(FP)
    expect(attrs['tokenscope.launch_code_hash']).toBe('ab'.repeat(32))
    const [plain] = buildBatches([{ ...entry, f: null, l: null }], INSTANCE)
    const keys = plain!.payload.resourceLogs[0]!.resource.attributes.map(
      (kv: { key: string }) => kv.key,
    )
    expect(keys).not.toContain('repo.fingerprint')
    expect(keys).not.toContain('tokenscope.launch_code_hash')
    const two = buildBatches([entry, { ...entry, f: null }], INSTANCE)
    expect(two).toHaveLength(2)
  })

  it('carries neither while placement is not allowed, even for entries stamped before the switch went off', async () => {
    const { buildBatches } = await import('../../../plugin/scripts/copilot-usage.mjs')
    const entry = { r: { timeUnixNano: '1', attributes: [] }, h: null, o: null, a: null, s: 'cli', f: FP, l: 'ab'.repeat(32) }
    const batches = buildBatches([entry], INSTANCE, { placing: false })
    const keys = batches.flatMap((b: { payload: { resourceLogs: Array<{ resource: { attributes: Array<{ key: string }> } }> } }) =>
      b.payload.resourceLogs[0]!.resource.attributes.map((kv) => kv.key),
    )
    expect(keys).not.toContain('repo.fingerprint')
    expect(keys).not.toContain('tokenscope.launch_code_hash')
    expect(batches[0]!.entries[0]).toMatchObject({ f: FP, l: 'ab'.repeat(32) })
  })
})

describe('stretches a session could not send before it ended', () => {
  const OTHER = '9a1e0000-0000-4000-8000-0000000000b2'
  const strand = async (sessionId: string, tool = 'claude-code') => {
    const down = (async () => {
      throw new Error('down')
    }) as unknown as typeof fetch
    if (tool !== 'claude-code') writeSettings(dir, tool, ON)
    await handleToolEvent(base({ tool, sessionId, kind: 'command', command: 'npm test', from: T('01:00:00'), now: NOW, fetchImpl: down, run: gitRunner({ branch: 'feat/1566-x' }).run }))
    expect(loadState(dir, sessionId).outbox).toHaveLength(1)
    const idle = new Date(Date.now() - 40 * 60_000)
    utimesSync(statePath(dir, sessionId), idle, idle)
  }

  it('a later session of the same tool sends them with their own session id and time', async () => {
    await strand(OTHER)
    const out = okFetch()
    const tried = await deliverStrandedStretches({ tool: 'claude-code', dir, env: ENV, fetchImpl: out.fetchImpl, now: Date.now(), skipSessionId: SESSION })
    expect(tried).toBe(1)
    expect(bodies(out.calls).map((b: { session_id: string; from: string; activity: string }) => [b.session_id, b.from, b.activity])).toEqual([[OTHER, T('01:00:00'), 'Testing']])
    expect(loadState(dir, OTHER).outbox).toEqual([])
  })

  it('never sends the running session, nor another tool\'s session with this tool\'s credential', async () => {
    await strand(SESSION)
    await strand(OTHER, 'copilot-cli')
    const out = okFetch()
    expect(await deliverStrandedStretches({ tool: 'claude-code', dir, env: ENV, fetchImpl: out.fetchImpl, now: Date.now(), skipSessionId: SESSION })).toBe(0)
    expect(out.calls).toHaveLength(0)
    expect(loadState(dir, OTHER).outbox).toHaveLength(1)
  })

  it('the end of a Claude session gives an earlier stranded session its next try', async () => {
    await strand(OTHER)
    const out = okFetch()
    await runWorkEndHook({
      dir,
      env: ENV,
      stdin: Object.assign(Readable.from([JSON.stringify({ session_id: SESSION, cwd: '/work/widgets' })]), { isTTY: false }),
      fetchImpl: out.fetchImpl,
      run: gitRunner({ branch: 'feat/1566-x' }).run,
      runGh: noGh,
    })
    expect(bodies(out.calls).map((b: { session_id: string }) => b.session_id)).toEqual([OTHER])
  })

  it('leaves a session alone while it may still be running, and one written by another device instance', async () => {
    await strand(OTHER)
    const now = new Date()
    utimesSync(statePath(dir, OTHER), now, now)
    const out = okFetch()
    expect(await deliverStrandedStretches({ tool: 'claude-code', dir, env: ENV, fetchImpl: out.fetchImpl, now: Date.now() })).toBe(0)
    const idle = new Date(Date.now() - 40 * 60_000)
    utimesSync(statePath(dir, OTHER), idle, idle)
    const elsewhere = BEARER.replace(INSTANCE, '9a1e0000-0000-4000-8000-0000000000f9')
    writeFileSync(join(dir, 'oauth-access.claude-code.json'), JSON.stringify({ bearer_endpoint: elsewhere, access_token: 'tok' }))
    expect(await deliverStrandedStretches({ tool: 'claude-code', dir, env: { TOKENSCOPE_BEARER_ENDPOINT: elsewhere }, fetchImpl: out.fetchImpl, now: Date.now() })).toBe(0)
    expect(out.calls).toHaveLength(0)
    expect(loadState(dir, OTHER).outbox).toHaveLength(1)
  })

  it('sends a long outbox within its time budget and keeps the rest, in order, for later', async () => {
    await strand(OTHER)
    const st = loadState(dir, OTHER)
    const one = st.outbox[0]!
    const many = Array.from({ length: 8 }, (_, i) => ({ ...one, key: `k${i}`, from: T(`01:0${i}:00`) }))
    saveState(dir, OTHER, { ...st, outbox: many })
    const idle = new Date(Date.now() - 40 * 60_000)
    utimesSync(statePath(dir, OTHER), idle, idle)
    let clock = Date.now()
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const out = okFetch()
    const slow = (async (url: string, init: RequestInit & { body?: string }) => {
      clock += 4_000
      return out.fetchImpl(url, init)
    }) as unknown as typeof fetch
    try {
      await deliverStrandedStretches({ tool: 'claude-code', dir, env: ENV, fetchImpl: slow, now: clock })
    } finally {
      spy.mockRestore()
    }
    expect(out.calls).toHaveLength(3)
    expect(loadState(dir, OTHER).outbox.map((e: { from: string }) => e.from)).toEqual([3, 4, 5, 6, 7].map((i) => T(`01:0${i}:00`)))
  })

  it('leaves state older than a day alone', async () => {
    await strand(OTHER)
    const out = okFetch()
    expect(await deliverStrandedStretches({ tool: 'claude-code', dir, env: ENV, fetchImpl: out.fetchImpl, now: Date.now() + 25 * 3600_000 })).toBe(0)
    expect(out.calls).toHaveLength(0)
  })
})

describe('Claude Code calls with no hook, read back from the transcript', () => {
  const call = (id: string, name: string, input: Record<string, unknown>, at: string) =>
    JSON.stringify({ type: 'assistant', timestamp: T(at), message: { content: [{ type: 'tool_use', id, name, input }] } })
  const result = (id: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
  const transcript = (...lines: string[]) => {
    const file = join(makeDir(), 't.jsonl')
    writeFileSync(file, lines.join('\n') + '\n')
    return file
  }
  const hookIn = (file: string, id: string, tool_name: string, tool_input: Record<string, unknown>) =>
    Object.assign(
      Readable.from([JSON.stringify({ session_id: SESSION, tool_name, tool_input, cwd: '/work/widgets', transcript_path: file, tool_use_id: id })]),
      { isTTY: false },
    )

  it('reads each call once from a cursor: tool, command or path, failure and time, never bookkeeping or content', () => {
    const file = transcript(
      'junk',
      call('t1', 'Read', { file_path: '/work/widgets/old.md' }, '01:00:00'),
      call('t2', 'Bash', { command: 'npm test' }, '01:01:00'),
      call('t3', 'Grep', { pattern: 'secret-ish', path: '/work/widgets/src' }, '01:02:00'),
      call('t4', 'TodoWrite', { todos: [] }, '01:03:00'),
      call('t5', 'WebFetch', { url: 'https://example.test' }, '01:04:00'),
      call('t6', 'Edit', { file_path: '/work/widgets/a.ts', new_string: 'secret-ish' }, '01:05:00'),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't6', is_error: true, content: 'secret-ish' }] } }),
    )
    const first = readToolCalls(file, 0)!
    expect(first.calls.map((c) => ({ ...c, line: undefined }))).toEqual([
      { id: 't1', kind: 'read', toolName: 'Read', command: null, path: '/work/widgets/old.md', from: T('01:00:00'), failed: false, done: false, line: undefined },
      { id: 't2', kind: 'command', toolName: 'Bash', command: 'npm test', path: null, from: T('01:01:00'), failed: false, done: false, line: undefined },
      { id: 't3', kind: 'read', toolName: 'Grep', command: null, path: '/work/widgets/src', from: T('01:02:00'), failed: false, done: false, line: undefined },
      { id: 't5', kind: 'other', toolName: 'WebFetch', command: null, path: null, from: T('01:04:00'), failed: false, done: false, line: undefined },
      { id: 't6', kind: 'edit', toolName: 'Edit', command: null, path: '/work/widgets/a.ts', from: T('01:05:00'), failed: true, done: true, line: undefined },
    ])
    expect(first.calls[1]!.line).toBe(Buffer.byteLength('junk\n' + call('t1', 'Read', { file_path: '/work/widgets/old.md' }, '01:00:00') + '\n'))
    expect(JSON.stringify(first)).not.toContain('secret-ish')
    expect(readToolCalls(file, first.offset)).toEqual({ calls: [], offset: first.offset, full: false })
    appendFileSync(file, call('t7', 'Read', { file_path: '/work/widgets/b.md' }, '01:06:00') + '\n' + '{"type":"assistant","partial')
    const next = readToolCalls(file, first.offset)!
    expect(next.calls.map((c) => c.id)).toEqual(['t7'])
    expect(readToolCalls(file, next.offset)!.calls).toEqual([])
    expect(readToolCalls(file, 10 ** 9)!.calls).toEqual([])
    expect(readToolCalls('rel.jsonl', 0)).toBeNull()
    expect(readToolCalls(join(makeDir(), 'none.jsonl'), 0)).toBeNull()
  })

  it('a call still running waits for its outcome: a deploy that fails later never opens Release', async () => {
    const deploy = call('t1', 'Bash', { command: 'gh workflow run deploy.yml' }, '01:00:00')
    const ls = call('t2', 'Bash', { command: 'ls' }, '01:00:01')
    const lsDone = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2' }] } })
    const file = transcript(deploy, ls, lsDone)
    const out = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    await runWorkDetectHook({ dir, env: ENV, stdin: hookIn(file, 't2', 'Bash', { command: 'ls' }), fetchImpl: out.fetchImpl, run: git.run, runGh: noGh })
    expect(out.calls).toHaveLength(0)
    appendFileSync(file, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true }] } }) + '\n')
    const failedHook = Object.assign(
      Readable.from([JSON.stringify({ session_id: SESSION, tool_name: 'Bash', tool_input: { command: 'gh workflow run deploy.yml' }, cwd: '/work/widgets', transcript_path: file, tool_use_id: 't1', hook_event_name: 'PostToolUseFailure' })]),
      { isTTY: false },
    )
    await runWorkDetectHook({ dir, env: ENV, stdin: failedHook, fetchImpl: out.fetchImpl, run: git.run, runGh: noGh })
    expect(bodies(out.calls).map((b: { activity: string | null }) => b.activity)).not.toContain('Release')
    expect(loadState(dir, SESSION).cursor.ids).toEqual(expect.arrayContaining(['t1', 't2']))
  })

  const stubCall = (id: string, command: string, at: string, line: number, done = true) => ({ id, kind: 'command', toolName: 'Bash', command, path: null, from: T(at), failed: false, done, line })
  const batch = (readCalls: unknown, extra: Record<string, unknown> = {}) =>
    handleClaudeCalls(base({ transcriptPath: '/t/x.jsonl', readCalls, now: NOW, run: gitRunner({ branch: 'feat/1566-x' }).run, ...extra }))

  it('one batch stops at its deadline and keeps its place; each call is saved before it is sent', async () => {
    const calls = ['npm test', 'gh workflow run deploy.yml', 'npm test', 'gh workflow run deploy.yml', 'npm test'].map((c, i) => stubCall(`c${i}`, c, `01:0${i}:00`, 100 * i))
    let clock = Date.now()
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const out = okFetch()
    const savedAtPost: Array<{ offset: number; ids: string[] }> = []
    const slow = (async (url: string, init: RequestInit & { body?: string }) => {
      savedAtPost.push(structuredClone(loadState(dir, SESSION).cursor))
      clock += 4_000
      return out.fetchImpl(url, init)
    }) as unknown as typeof fetch
    try {
      await batch(() => ({ calls, offset: 999, full: false }), { fetchImpl: slow })
    } finally {
      spy.mockRestore()
    }
    expect(out.calls).toHaveLength(3)
    expect(savedAtPost[0]).toEqual({ offset: 0, ids: ['c0'] })
    expect(savedAtPost[1]).toEqual({ offset: 100, ids: ['c0', 'c1'] })
    expect(loadState(dir, SESSION).cursor).toEqual({ offset: 300, ids: ['c0', 'c1', 'c2'] })
  })

  it('a slow read still feeds one call per batch, so the end always moves on', async () => {
    let clock = Date.now()
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const out = okFetch()
    let r: { more?: boolean; fed?: number } | undefined
    try {
      r = await batch(() => {
        clock += 20_000
        return { calls: [stubCall('s0', 'npm test', '01:00:00', 0), stubCall('s1', 'npm test', '01:01:00', 100)], offset: 200, full: false }
      }, { fetchImpl: out.fetchImpl, final: true })
    } finally {
      spy.mockRestore()
    }
    expect(r).toMatchObject({ more: true, fed: 1 })
    expect(loadState(dir, SESSION).cursor).toEqual({ offset: 100, ids: ['s0'] })
  })

  it('reaching the window cap with a cut window left reports more to read', async () => {
    const out = okFetch()
    let n = 0
    const r = await batch((_p: string, o: number) => {
      n += 1
      return { calls: [], offset: o + 10, full: true }
    }, { fetchImpl: out.fetchImpl, final: true })
    expect(n).toBe(64)
    expect(r).toMatchObject({ more: true })
  })

  it('a deploy with no result when the session ends is fed as failed, never Release', async () => {
    const out = okFetch()
    await batch(() => ({ calls: [stubCall('d0', 'npm test', '01:00:00', 0), stubCall('d1', 'gh workflow run deploy.yml', '01:01:00', 100, false)], offset: 200, full: false }), { fetchImpl: out.fetchImpl, final: true })
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).not.toContain('Release')
  })

  it('the session end does not decide while another process keeps the session locked', async () => {
    const file = join(makeDir(), 't.jsonl')
    writeFileSync(file, '')
    const lockPath = `${statePath(dir, SESSION)}.lock`
    mkdirSync(lockPath, { recursive: true })
    writeFileSync(join(lockPath, 'owner'), 'someone')
    const later = new Date(Date.now() + 3_600_000)
    utimesSync(lockPath, later, later)
    let clock = Date.now()
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 2_000))
    const out = okFetch()
    let r: unknown
    try {
      r = await runWorkEndHook({
        dir,
        env: ENV,
        stdin: Object.assign(Readable.from([JSON.stringify({ session_id: SESSION, cwd: '/work/widgets', transcript_path: file })]), { isTTY: false }),
        fetchImpl: out.fetchImpl,
        run: gitRunner({ branch: 'feat/1566-x' }).run,
        runGh: noGh,
      })
    } finally {
      spy.mockRestore()
    }
    expect(r).toMatchObject({ reason: 'busy' })
    expect(out.calls).toHaveLength(0)
  })

  it('the session end goes on past a batch deadline until every call is fed', async () => {
    const lines: string[] = []
    ;['npm test', 'gh workflow run deploy.yml', 'npm test', 'gh workflow run deploy.yml', 'npm test'].forEach((c, i) => {
      lines.push(JSON.stringify({ type: 'assistant', timestamp: T(`01:0${i}:00`), message: { content: [{ type: 'tool_use', id: `e${i}`, name: 'Bash', input: { command: c } }] } }))
      lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `e${i}` }] } }))
    })
    const file = join(makeDir(), 't.jsonl')
    writeFileSync(file, lines.join('\n') + '\n')
    let clock = Date.now()
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const out = okFetch()
    const slow = (async (url: string, init: RequestInit & { body?: string }) => {
      clock += 4_000
      return out.fetchImpl(url, init)
    }) as unknown as typeof fetch
    try {
      await runWorkEndHook({
        dir,
        env: ENV,
        stdin: Object.assign(Readable.from([JSON.stringify({ session_id: SESSION, cwd: '/work/widgets', transcript_path: file })]), { isTTY: false }),
        fetchImpl: slow,
        run: gitRunner({ branch: 'feat/1566-x' }).run,
        runGh: noGh,
      })
    } finally {
      spy.mockRestore()
    }
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Testing', 'Release', 'Testing', 'Release', 'Testing'])
    expect(loadState(dir, SESSION).cursor.ids).toEqual(['e0', 'e1', 'e2', 'e3', 'e4'])
  })

  it('a call still running in a window cut at its size limit is fed as it stands, and the session end reads every window', async () => {
    const out = okFetch()
    await batch(() => ({ calls: [stubCall('p1', 'npm test', '01:00:00', 0, false)], offset: 500, full: true }), { fetchImpl: out.fetchImpl })
    expect(loadState(dir, SESSION).cursor.ids).toEqual(['p1'])
    const windows: Record<number, unknown> = {
      500: { calls: [stubCall('w1', 'gh workflow run deploy.yml', '01:01:00', 500)], offset: 900, full: true },
      900: { calls: [stubCall('w2', 'npm test', '01:02:00', 900)], offset: 1200, full: false },
    }
    await batch((_p: string, o: number) => windows[o] ?? { calls: [], offset: o, full: false }, { fetchImpl: out.fetchImpl, final: true })
    expect(loadState(dir, SESSION).cursor).toEqual({ offset: 1200, ids: ['p1', 'w1', 'w2'] })
  })

  it('a call whose result lies past a cut window is read again with it', async () => {
    const out = okFetch()
    const windows: Record<number, unknown> = {
      0: { calls: [stubCall('c0', 'npm test', '01:00:00', 0), stubCall('c1', 'gh workflow run deploy.yml', '01:01:00', 100, false)], offset: 500, full: true },
      100: { calls: [stubCall('c1', 'gh workflow run deploy.yml', '01:01:00', 100)], offset: 600, full: false },
    }
    await batch((_p: string, o: number) => windows[o] ?? { calls: [], offset: o, full: false }, { fetchImpl: out.fetchImpl, final: true })
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toContain('Release')
  })

  it('a failed review read is not remembered: the next commit is not Rework', async () => {
    const git = gitRunner({ branch: 'feat/1566-x', subject: 'fix: finding' })
    const out = okFetch()
    await handleToolEvent(base({ kind: 'command', toolName: 'Bash', command: 'gh pr diff 3', failed: true, now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: [] }))
    await handleToolEvent(base({ kind: 'command', toolName: 'Bash', command: 'git commit -m "fix: finding"', now: NOW, fetchImpl: out.fetchImpl, run: git.run, orgRules: [] }))
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Development'])
  })

  it('stretches queued before the device was enrolled again are dropped, never sent with the new credential', async () => {
    const down = (async () => {
      throw new Error('down')
    }) as unknown as typeof fetch
    const git = gitRunner({ branch: 'feat/1566-x' })
    await handleToolEvent(base({ kind: 'command', command: 'npm test', from: T('01:00:00'), now: NOW, fetchImpl: down, run: git.run }))
    expect(loadState(dir, SESSION).outbox).toHaveLength(1)
    const elsewhere = BEARER.replace(INSTANCE, '9a1e0000-0000-4000-8000-0000000000f8')
    writeFileSync(join(dir, 'oauth-access.claude-code.json'), JSON.stringify({ bearer_endpoint: elsewhere, access_token: 'tok' }))
    const out = okFetch()
    await handleToolEvent(base({ kind: 'command', command: 'gh workflow run deploy.yml', from: T('01:01:00'), now: NOW + 3_600_000, env: { TOKENSCOPE_BEARER_ENDPOINT: elsewhere }, fetchImpl: out.fetchImpl, run: git.run }))
    expect(bodies(out.calls).map((b: { activity: string; from: string }) => [b.activity, b.from])).toEqual([['Release', T('01:01:00')]])
    expect(loadState(dir, SESSION).instance).toBe('9a1e0000-0000-4000-8000-0000000000f8')
  })

  it('a resumed session feeds no call twice: its second end sends nothing new', async () => {
    const cache = join(dir, 'work-settings.claude-code.json')
    const rules = [{ field: 'path', match_type: 'glob', pattern: 'docs/**', activity: 'Documentation', use_case: null }]
    writeFileSync(cache, JSON.stringify({ ...JSON.parse(readFileSync(cache, 'utf8')), rules }))
    const file = transcript(call('t1', 'Read', { file_path: '/work/widgets/docs/a.md' }, '01:00:00'), call('t2', 'Read', { file_path: '/work/widgets/src/b.ts' }, '01:01:00'))
    const endIn = () => Object.assign(Readable.from([JSON.stringify({ session_id: SESSION, cwd: '/work/widgets', transcript_path: file })]), { isTTY: false })
    const out = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    await runWorkEndHook({ dir, env: ENV, stdin: endIn(), fetchImpl: out.fetchImpl, run: git.run, runGh: noGh })
    const first = out.calls.length
    expect(first).toBeGreaterThan(0)
    await runWorkEndHook({ dir, env: ENV, stdin: endIn(), fetchImpl: out.fetchImpl, run: git.run, runGh: noGh })
    expect(out.calls.length).toBe(first)
  })

  it('calls before a failed edit are still fed by the next hook', async () => {
    const cache = join(dir, 'work-settings.claude-code.json')
    const rules = [{ field: 'path', match_type: 'glob', pattern: 'docs/**', activity: 'Documentation', use_case: null }]
    writeFileSync(cache, JSON.stringify({ ...JSON.parse(readFileSync(cache, 'utf8')), rules }))
    const file = transcript(
      call('t1', 'Read', { file_path: '/work/widgets/docs/a.md' }, '01:00:00'),
      result('t1'),
      call('t2', 'Edit', { file_path: '/work/widgets/docs/a.md' }, '01:01:00'),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true }] } }),
      call('t3', 'Bash', { command: 'ls' }, '01:02:00'),
    )
    const out = okFetch()
    await runWorkDetectHook({ dir, env: ENV, stdin: hookIn(file, 't3', 'Bash', { command: 'ls' }), fetchImpl: out.fetchImpl, run: gitRunner({ branch: 'feat/1566-x' }).run, runGh: noGh })
    expect(bodies(out.calls).map((b: { activity: string | null; from: string }) => [b.activity, b.from])[0]).toEqual(['Documentation', T('01:00:00')])
  })

  it('a session of only reading with bookkeeping calls is still Review', async () => {
    const file = transcript(
      call('t1', 'Read', { file_path: '/work/widgets/a.md' }, '01:00:00'),
      call('t2', 'TodoWrite', { todos: [] }, '01:01:00'),
      call('t3', 'Grep', { path: '/work/widgets' }, '01:02:00'),
    )
    const out = okFetch()
    await runWorkEndHook({
      dir,
      env: ENV,
      stdin: Object.assign(Readable.from([JSON.stringify({ session_id: SESSION, cwd: '/work/widgets', transcript_path: file })]), { isTTY: false }),
      fetchImpl: out.fetchImpl,
      run: gitRunner({ branch: 'feat/1566-x' }).run,
      runGh: noGh,
    })
    expect(bodies(out.calls).map((b: { activity: string; from: string }) => [b.activity, b.from])).toEqual([['Review', T('01:00:00')]])
  })

  it('another tool between two hooked calls ends the stretch in force, as on Copilot', async () => {
    const file = transcript(
      call('t1', 'Bash', { command: 'npm test' }, '01:00:00'),
      result('t1'),
      call('t2', 'WebFetch', { url: 'https://example.test' }, '01:01:00'),
      result('t2'),
      call('t3', 'Bash', { command: 'ls' }, '01:02:00'),
    )
    const out = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    await runWorkDetectHook({ dir, env: ENV, stdin: hookIn(file, 't1', 'Bash', { command: 'npm test' }), fetchImpl: out.fetchImpl, run: git.run, runGh: noGh })
    await runWorkDetectHook({ dir, env: ENV, stdin: hookIn(file, 't3', 'Bash', { command: 'ls' }), fetchImpl: out.fetchImpl, run: git.run, runGh: noGh })
    expect(bodies(out.calls).map((b: { activity: string | null; from: string }) => [b.activity, b.from])).toEqual([
      ['Testing', T('01:00:00')],
      [null, T('01:01:00')],
    ])
  })

  it('a session of only reading follows an organisation path rule on its reads instead of Review', async () => {
    const cache = join(dir, 'work-settings.claude-code.json')
    const rules = [{ field: 'path', match_type: 'glob', pattern: 'docs/**', activity: 'Documentation', use_case: null }]
    writeFileSync(cache, JSON.stringify({ ...JSON.parse(readFileSync(cache, 'utf8')), rules }))
    const file = transcript(
      call('t1', 'Read', { file_path: '/work/widgets/docs/guide.md' }, '01:00:00'),
      call('t2', 'Grep', { path: '/work/widgets/docs' }, '01:01:00'),
    )
    const out = okFetch()
    await runWorkEndHook({
      dir,
      env: ENV,
      stdin: Object.assign(Readable.from([JSON.stringify({ session_id: SESSION, cwd: '/work/widgets', transcript_path: file })]), { isTTY: false }),
      fetchImpl: out.fetchImpl,
      run: gitRunner({ branch: 'feat/1566-x' }).run,
      runGh: noGh,
    })
    expect(bodies(out.calls).map((b: { activity: string }) => b.activity)).toEqual(['Documentation'])
  })
})
