import { describe, it, expect } from 'vitest'
import { ACTIVITY_LABEL_MAX, PROJECT_NAME_MAX, cleanDisplayText, displayText } from '../../../shared/schemas/display-text'

describe('displayText counts code points, as Postgres char_length does', () => {
  it('an emoji is one character: exactly max passes, max+1 fails', () => {
    const s = displayText(PROJECT_NAME_MAX)
    expect(s.safeParse('😀'.repeat(PROJECT_NAME_MAX)).success).toBe(true)
    expect(s.safeParse('😀'.repeat(PROJECT_NAME_MAX + 1)).success).toBe(false)
  })
  it('accepts CJK, Arabic and Cyrillic; rejects tabs, newlines and escapes; trims when asked', () => {
    const s = displayText(ACTIVITY_LABEL_MAX, { trim: true })
    for (const ok of ['設計レビュー', 'مراجعة', 'Ревью', '  padded  ']) expect(s.safeParse(ok).success, ok).toBe(true)
    for (const bad of ['a\tb', 'a\nb', 'a\u001b[2Jb', '', '   ']) expect(s.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    expect(s.parse('  padded  ')).toBe('padded')
  })
})

describe('C1 controls are controls too', () => {
  it('rejects U+009B (one-character CSI) and the rest of U+0080-U+009F; accepts Latin-1 letters', () => {
    const s = displayText(PROJECT_NAME_MAX)
    for (const bad of ['ok\u009b2J', 'a\u0080b', 'a\u009fb']) expect(s.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    for (const ok of ['Café é ñ ü', 'a\u00a0b']) expect(s.safeParse(ok).success, ok).toBe(true)
  })
  it('the cleaner strips them on the way out', () => {
    expect(cleanDisplayText('ok\u009b2J', 64)).toBe('ok 2J')
  })
})

describe('cleanDisplayText bounds a legacy value on the way out', () => {
  it('leaves a valid value unchanged', () => {
    expect(cleanDisplayText('Project Ålpha 😀', PROJECT_NAME_MAX)).toBe('Project Ålpha 😀')
  })
  it('turns control runs into one space, trims, and cuts to max code points', () => {
    expect(cleanDisplayText('a\n\u001b[2Jb\t', 64)).toBe('a [2Jb')
    expect([...cleanDisplayText('😀'.repeat(70), 64)].length).toBe(64)
  })
})

describe('invisible format characters', () => {
  const s = displayText(PROJECT_NAME_MAX)

  it.each([
    ['tag characters', 'a\u{e0041}\u{e0042}b'],
    ['a zero-width space', 'a\u200bb'],
    ['a soft hyphen', 'a\u00adb'],
    ['a bidi override', 'a\u202eb'],
    ['a joiner between Latin letters', 'a\u200db'],
    ['a non-joiner between Latin letters', 'a\u200cb'],
    ['a direction mark in a left-to-right name', 'ab\u200e'],
  ])('refuses %s, and the cleaner strips it', (_name, value) => {
    expect(s.safeParse(value).success).toBe(false)
    expect(cleanDisplayText(value, 64)).toBe(value.replace(/\p{Cf}/gu, ''))
  })

  it('drops the second of two joiners or direction marks', () => {
    for (const bad of ['می\u200c\u200cخ', 'م\u200e\u200f']) expect(s.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
  })

  it.each([
    ['an emoji family', '👨\u200d👩\u200d👧'],
    ['an emoji with a skin tone', '👩🏽\u200d💻'],
    ['an emoji with a variation selector', '🏳\ufe0f\u200d🌈'],
    ['the flag of Scotland', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} office'],
    ['a keycap', '1\ufe0f\u20e3 first'],
    ['a Han variant', '葛\u{E0100}城'],
    ['a Persian non-joiner', 'می\u200cخواهم'],
    ['a Sinhala joiner', 'ශ්\u200dරී'],
    ['a Hebrew name with right-to-left marks', 'פרויקט \u200f(API)\u200f'],
    ['an Arabic name with a left-to-right mark', 'مشروع \u200eAI'],
    ['an Arabic number sign', '\u06dd١'],
  ])('keeps %s', (_name, value) => {
    expect(s.safeParse(value).success).toBe(true)
    expect(cleanDisplayText(value, 64)).toBe(value)
  })

  it.each([
    ['variation selectors after a letter', 'a\u{E0100}\u{E0101}b', 'ab'],
    ['a run of them after a Han character', '葛\u{E0100}\u{E0101}', '葛\u{E0100}'],
    ['a filler that draws nothing', 'a\u3164b', 'ab'],
  ])('refuses and strips %s', (_name, value, cleaned) => {
    expect(s.safeParse(value).success).toBe(false)
    expect(cleanDisplayText(value, 64)).toBe(cleaned)
  })

  it('refuses a flag that hides other text in its tags', () => {
    const hidden = `\u{1F3F4}${[...'ignore'].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join('')}\u{E007F}`
    expect(s.safeParse(hidden).success).toBe(false)
    expect(cleanDisplayText(hidden, 64)).toBe('\u{1F3F4}')
  })
})
