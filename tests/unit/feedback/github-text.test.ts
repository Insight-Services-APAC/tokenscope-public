// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commentBody, hasMarker, issueBody, issueMarker, issueTitle, replyIn, type IssueFacts } from '../../../server/feedback/github/text'
import { appKeyBase64 } from '../../../server/feedback/github/connection'
import { GithubAppAuth } from '../../../server/reconciliation/adapters/github-app-auth'
import { FAKE_APP_ID, FAKE_APP_PEM } from '../../helpers/fake-github'

const ID = '9a1e0000-0000-4000-8000-000000000001'
const facts: IssueFacts = {
  id: ID, kind: 'wrong', text: 'Monday is low', sender: 'Priya Iyer', role: 'developer', pageName: 'My usage', pagePath: '/usage',
  version: '1.0.15', browser: 'Edge 143', picture: 'none',
}
function readAsMarkup(body: string): string {
  let fence: string | null = null
  return body.split('\n').filter((l) => {
    const run = /^(`{3,})(text)?$/.exec(l)
    if (fence === null && run) { fence = run[1]!; return false }
    if (fence !== null) { if (run && !run[2] && run[1]!.length >= fence.length) fence = null; return false }
    return true
  }).join('\n')
}

describe('the text of an issue', () => {
  it.each([
    '@dana and @example/team, see #12, GH-12, other/repo#3, https://github.com/a/b/issues/4',
    '```\n@dana\n```\n# Heading\n<details><img src=x>',
    '````text\n`````\n@dana',
    '~~~\n</pre> @dana',
    `<!-- x -->\n${issueMarker('9a1e0000-0000-4000-8000-000000000002')}\nTo reporter:\n@dana`,
    'line\r\n```\r```\u2028@dana',
  ])('keeps %j inside a block it cannot leave', (text) => {
    for (const body of [issueBody({ ...facts, text }), commentBody({ id: ID, fromAdmin: false, text })]) {
      expect(readAsMarkup(body)).not.toMatch(/@dana|#12|GH-12|Heading|details|issues\/4/)
      expect(body.split('\n')[0]).toMatch(/^<!-- tokenscope-(feedback|message):9a1e0000-0000-4000-8000-000000000001 -->$/)
    }
  })

  it('a name with a line break or a fence cannot leave its block either', () => {
    expect(readAsMarkup(issueBody({ ...facts, sender: 'Eve\n```\n@dana' }))).not.toContain('@dana')
  })

  it('reads as typed: only a very long line is broken, at a space', () => {
    const long = 'word '.repeat(50).trim()
    const body = issueBody({ ...facts, text: `  two spaces\n\n${long}\n${'x'.repeat(300)}` })
    expect(body).toContain('  two spaces\n\nword')
    expect(body).toContain('x'.repeat(300))
    expect(body.replaceAll('\n', '')).toContain(long)
    expect(Math.max(...body.split('\n').filter((l) => l.startsWith('word')).map((l) => l.trimEnd().length))).toBeLessThanOrEqual(100)
  })

  it('the title mentions nobody and refers to nothing', () => {
    const title = issueTitle('@dana #12 GH-12 https://github.com/a/b/issues/4')
    expect(title).not.toMatch(/@dana|#12|GH-12|:\/\//)
    expect(title.replaceAll('\u200b', '')).toBe('@dana #12 GH-12 https://github.com/a/b/issues/4')
  })

  it('says there is a picture also when the address of TokenScope is not known', () => {
    expect(issueBody({ ...facts, picture: 'no-address' })).toContain('There is a picture.')
    expect(issueBody({ ...facts, picture: { url: 'https://tokenscope.example.test/p' } })).toContain('(https://tokenscope.example.test/p)')
  })

  it('a marker counts only as the first line', () => {
    expect(hasMarker(`${issueMarker(ID)}\r\nx`, issueMarker(ID))).toBe(true)
    expect(hasMarker(`x\n${issueMarker(ID)}`, issueMarker(ID))).toBe(false)
    expect(hasMarker(null, issueMarker(ID))).toBe(false)
  })
})

describe('To reporter:', () => {
  it.each([
    ['To reporter:\nYes', 'Yes'],
    ['To reporter:  \r\nYes\r\nand no', 'Yes\nand no'],
    ['To reporter:\n\n  ', null],
    ['To reporter:', null],
    ['to reporter:\nYes', null],
    [' To reporter:\nYes', null],
    ['To reporter: Yes', null],
    ['Hi\nTo reporter:\nYes', null],
    [null, null],
  ])('%j gives %j', (body, text) => expect(replyIn(body)).toBe(text))

  it('is cut to what an answer may hold', () => expect(replyIn(`To reporter:\n${'x'.repeat(9000)}`)!.length).toBeLessThanOrEqual(2000))
})

describe('the key', () => {
  const b64 = Buffer.from(FAKE_APP_PEM).toString('base64')
  it.each([
    ['base64', b64],
    ['base64 in lines', b64.replace(/(.{76})/g, '$1\n')],
    ['PEM', FAKE_APP_PEM],
    ['spaces', FAKE_APP_PEM.replace(/\n/g, ' ')],
    ['the characters \\n', FAKE_APP_PEM.replace(/\n/g, '\\n')],
    ['base64 of the flattened key', Buffer.from(FAKE_APP_PEM.replace(/\n/g, ' ')).toString('base64')],
  ])('is read from %s', (_what, raw) => expect(Buffer.from(appKeyBase64(raw)!, 'base64').toString()).toBe(FAKE_APP_PEM))
  it('is refused when it is something else', () => expect(appKeyBase64('bm90IGEga2V5')).toBeNull())
})

describe('the installation on a repository', () => {
  afterEach(() => vi.restoreAllMocks())
  const auth = (status: number, body: unknown) =>
    new GithubAppAuth(FAKE_APP_ID, Buffer.from(FAKE_APP_PEM).toString('base64'), (async () => new Response(JSON.stringify(body), { status })) as never)

  it('gives its permissions, and says when there is none', async () => {
    expect(await auth(200, { id: 7, app_id: Number(FAKE_APP_ID), permissions: { issues: 'write' } }).repoInstallation('a', 'b')).toEqual({
      detail: { status: 'active', installationId: 7, appId: Number(FAKE_APP_ID) },
      permissions: { issues: 'write' },
    })
    expect((await auth(404, {}).repoInstallation('a', 'b')).detail.status).toBe('not-found')
  })
})
