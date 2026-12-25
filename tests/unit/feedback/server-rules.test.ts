// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readPicture } from '../../../server/feedback/picture'
import { cleanRepository, issueDraft, issueInRepository, redactSender } from '../../../server/feedback/issue'
import { answerStart, browserName, feedbackName, givenName } from '../../../server/feedback/wording'
import { FEEDBACK_PICTURE_MAX_BYTES } from '../../../shared/schemas/feedback'

const jpeg = (n = 32) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(n - 3, 1)])
const webp = Buffer.from('RIFF\u0010\u0000\u0000\u0000WEBPVP8 xxxx', 'latin1')
const b64 = (b: Buffer) => b.toString('base64')

describe('the picture is read strictly', () => {
  it('takes a JPEG and a WebP whose first bytes agree with the type', () => {
    expect(readPicture({ type: 'image/jpeg', base64: b64(jpeg()) })).toEqual({ bytes: jpeg() })
    expect(readPicture({ type: 'image/webp', base64: b64(webp) })).toEqual({ bytes: webp })
    expect(readPicture({ type: 'image/jpeg', base64: b64(jpeg(FEEDBACK_PICTURE_MAX_BYTES)) })).toHaveProperty('bytes')
  })

  it.each([
    ['WebP bytes called JPEG', 'image/jpeg', b64(webp)],
    ['JPEG bytes called WebP', 'image/webp', b64(jpeg())],
    ['another RIFF file', 'image/webp', b64(Buffer.from('RIFF\u0010\u0000\u0000\u0000WAVEfmt xxxx', 'latin1'))],
    ['a web page', 'image/jpeg', b64(Buffer.from('<html><script>x</script>'))],
    ['only the first bytes', 'image/jpeg', b64(Buffer.from([0xff, 0xd8, 0xff]))],
    ['a data address', 'image/jpeg', `data:image/jpeg;base64,${b64(jpeg())}`],
    ['the URL alphabet', 'image/jpeg', b64(Buffer.concat([jpeg(33), Buffer.from([0xff, 0xff, 0xff])])).replace(/\//g, '_')],
    ['a line break inside', 'image/jpeg', `${b64(jpeg()).slice(0, 8)}\n${b64(jpeg()).slice(8)}`],
    ['one byte too many', 'image/jpeg', b64(jpeg(FEEDBACK_PICTURE_MAX_BYTES + 1))],
  ] as const)('refuses %s', (_what, type, base64) => {
    expect(readPicture({ type, base64 })).toHaveProperty('refused')
  })
})

describe('what the text handed to GitHub leaves out', () => {
  it.each([
    ['Priya Iyer asked', '[removed] asked'],
    ["PRIYA\tIYER's and priya\u00a0iyer", "[removed]'s and [removed]"],
    ['Iyer, Priya', '[removed]'],
    ['mail priya.iyer+x@mail.example.test, please', 'mail [removed], please'],
    ['see /people/priya%40example.test/day', 'see /people/[removed]/day'],
    ['<priya@example.test> or lee_t@example.test.', '<[removed]> or [removed].'],
    ['Priyanka Iyerson and Priya alone stay', 'Priyanka Iyerson and Priya alone stay'],
    ['a price @ 5 and @someone stay', 'a price @ 5 and @someone stay'],
  ])('%j', (typed, handed) => {
    expect(redactSender(typed, 'Priya Iyer')).toBe(handed)
  })

  it('finds a name the directory writes last name first, with an accent or with characters a pattern would read', () => {
    expect(redactSender('Zoë Brontë wrote', 'Brontë, Zoë')).toBe('[removed] wrote')
    expect(redactSender('Zoe\u0308 Bronte\u0308 wrote', 'Zoë Brontë')).toBe('[removed] wrote')
    expect(redactSender('ask Kim (IT) Lee', 'Kim (IT) Lee')).toBe('ask [removed]')
  })

  it('finds the name as people write it when the directory adds a place to it', () => {
    expect(redactSender('Priya Iyer and Priya Iyer (AU)', 'Priya Iyer (AU)')).toBe('[removed] and [removed]')
    expect(redactSender('Priya Iyer wrote', 'Iyer, Priya (AU)')).toBe('[removed] wrote')
  })

  it('removes nothing for an empty name', () => {
    expect(redactSender('left as it is', ' ')).toBe('left as it is')
  })

  it('cleans before it cuts the title, so a cut leaves no half address or name', () => {
    const f = {
      kind: 'idea' as const, pageName: 'Home', pagePath: '/', appVersion: '1.0.0', senderName: 'Priya Iyer', adminUrl: 'https://x.test/admin/feedback',
    }
    for (const tail of ['priya.iyer@example.test', 'Priya Iyer']) {
      for (let pad = 55; pad < 80; pad++) {
        const d = issueDraft('https://github.com/a/b', { ...f, text: `${'x'.repeat(pad)} ${tail} end` })
        expect(d.title).not.toMatch(/priya|iyer|@/i)
        expect(Array.from(d.title).length).toBeLessThanOrEqual(80)
      }
    }
  })
})

describe('an issue address belongs to the set repository', () => {
  const REPO = 'https://github.com/Example-Org/feedback'
  it('takes it whatever the case of owner and repository, and keeps the set spelling', () => {
    expect(issueInRepository(REPO, `${REPO}/issues/7`)).toBe(`${REPO}/issues/7`)
    expect(issueInRepository(REPO, 'https://GitHub.com/example-org/FEEDBACK/issues/7')).toBe(`${REPO}/issues/7`)
    expect(issueInRepository('https://git.example.test:8443/a/b', 'https://git.example.test:8443/a/b/issues/1')).toBe('https://git.example.test:8443/a/b/issues/1')
  })

  it.each([
    'http://github.com/Example-Org/feedback/issues/7',
    'https://github.com.elsewhere.test/Example-Org/feedback/issues/7',
    'https://github.com:444/Example-Org/feedback/issues/7',
    'https://github.com/other/feedback/issues/7',
    'https://github.com/Example-Org/feedback2/issues/7',
    'https://github.com/Example-Org/feedback/issues/7?x=1',
    'https://github.com/Example-Org/feedback/issues/7?',
    'https://github.com/Example-Org/feedback/issues/7#top',
    'https://github.com/Example-Org/feedback/issues/7/',
    'https://github.com/Example-Org/feedback/issues/0',
    'https://github.com/Example-Org/feedback/issues/new',
    'https://github.com/Example-Org/feedback/pull/7',
    'https://user@github.com/Example-Org/feedback/issues/7',
    'https://github.com@elsewhere.test/Example-Org/feedback/issues/7',
    'javascript:alert(1)',
    'not an address',
  ])('refuses %s', (url) => {
    expect(issueInRepository(REPO, url)).toBeNull()
  })

  it('a repository address is one the browser leaves as it is', () => {
    expect(cleanRepository('https://github.com/a/b.git')).toBe('https://github.com/a/b')
    for (const bad of ['https://github.com/a/..', 'https://github.com/./b', 'https://github.com:443/a/b', 'https://github.com/a']) {
      expect(cleanRepository(bad), bad).toBeNull()
    }
  })
})

describe('names and short forms', () => {
  it('a feedback is named by its first line, at most 80 characters, never half a character', () => {
    expect(feedbackName('First line\r\nsecond')).toBe('First line')
    expect(feedbackName('x'.repeat(80))).toBe('x'.repeat(80))
    const cut = feedbackName('😀'.repeat(81))
    expect(Array.from(cut)).toHaveLength(80)
    expect(cut).toBe(`${'😀'.repeat(79)}…`)
  })

  it('the Inbox shows the first lines of an answer', () => {
    expect(answerStart('one\n\ntwo\nthree\nfour')).toBe('one\ntwo\nthree')
    expect(Array.from(answerStart('y'.repeat(2000)))).toHaveLength(240)
  })

  it('names the person who answered as people do', () => {
    expect(givenName('Lena Fischer')).toBe('Lena')
    expect(givenName('Fischer, Lena')).toBe('Fischer, Lena')
  })

  it.each([
    ['Edge 143', 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'],
    ['Chrome 143', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'],
    ['Firefox 146', 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0'],
    ['Safari 26', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15'],
    ['Safari 26', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'],
    ['Chrome 143', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.0.0 Mobile/15E148 Safari/604.1'],
    ['Unknown browser', '<script>alert(1)</script>'],
    ['Unknown browser', undefined],
  ])('%s', (short, ua) => {
    expect(browserName(ua)).toBe(short)
  })
})
