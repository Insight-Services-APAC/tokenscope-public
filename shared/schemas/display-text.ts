// why(security): control characters are refused so a name cannot render as something else in an agent or terminal, and invisible format characters so it cannot carry text a person does not see.
import { z } from 'zod'

export const NO_CONTROL_CHARS_RE = /^\P{Cc}*$/u

export const PROJECT_NAME_MAX = 200
export const ACTIVITY_LABEL_MAX = 64

const codePoints = (s: string) => [...s].length

const EMOJI_JOINER = '(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\uFE0F])\\u200D(?=\\p{Extended_Pictographic})'
const JOINING_SCRIPTS = ['Arabic', 'Syriac', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Myanmar', 'Khmer']
  .map((name) => `\\p{Script=${name}}`)
  .join('')
// why(invariant): Persian and Indic spelling put one joiner or non-joiner after a letter or vowel mark; after anything else it shows nothing and is refused.
const SPELLING_JOINER = `(?<=(?=[\\p{L}\\p{M}])[${JOINING_SCRIPTS}])[\\u200C\\u200D]`
// why(invariant): these number signs are format characters that are drawn.
const DRAWN_FORMAT = '[\\u0600-\\u0605\\u06DD\\u070F\\u0890\\u0891\\u08E2]'
// why(invariant): one variation selector may follow the character it styles: an emoji or keycap, a Han character, a Mongolian letter. Elsewhere it draws nothing and can carry text.
const EMOJI_STYLE = '(?<=[\\p{Emoji}\\p{Extended_Pictographic}])[\\uFE0E\\uFE0F]'
const HAN_VARIANT = '(?<=\\p{Script=Han})[\\uFE00-\\uFE02\\u{E0100}-\\u{E01EF}]'
const MONGOLIAN_VARIANT = '(?<=\\p{Script=Mongolian})[\\u180B-\\u180F]'
const ALLOWED = [EMOJI_JOINER, SPELLING_JOINER, DRAWN_FORMAT, EMOJI_STYLE, HAN_VARIANT, MONGOLIAN_VARIANT]
// why(invariant): a direction mark is ordinary punctuation in a name written right to left, one at a time; in any other name it only hides.
const DIRECTION_MARK = '(?<!\\p{Cf})[\\u061C\\u200E\\u200F](?!\\p{Cf})'
const RIGHT_TO_LEFT_RE = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u

// why(invariant): the England, Scotland and Wales flags are the only drawn uses of tag characters; any other run of them is hidden text.
const TAG_FLAG = '\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}'
const hiddenRe = (allowed: string[]) => new RegExp(`(${TAG_FLAG})|(?!${allowed.join('|')})[\\p{Cf}\\p{Default_Ignorable_Code_Point}]`, 'gu')
const HIDDEN_RE = hiddenRe(ALLOWED)
const HIDDEN_IN_RIGHT_TO_LEFT_RE = hiddenRe([...ALLOWED, DIRECTION_MARK])

function stripHidden(s: string): string {
  return s.replace(RIGHT_TO_LEFT_RE.test(s) ? HIDDEN_IN_RIGHT_TO_LEFT_RE : HIDDEN_RE, '$1')
}

export function displayText(max: number, opts: { trim?: boolean } = {}) {
  const base = opts.trim ? z.string().trim() : z.string()
  return base
    .refine((s) => codePoints(s) >= 1, { message: 'must not be empty' })
    .refine((s) => codePoints(s) <= max, { message: `must be at most ${max} characters` })
    .regex(NO_CONTROL_CHARS_RE, 'must not contain control characters')
    .refine((s) => stripHidden(s) === s, { message: 'must not contain invisible formatting characters' })
}

const CONTROL_RUN_RE = /\p{Cc}+/gu

export function cleanDisplayText(s: string, max: number): string {
  const cleaned = stripHidden(String(s ?? '')).replace(CONTROL_RUN_RE, ' ').trim()
  return codePoints(cleaned) <= max ? cleaned : [...cleaned].slice(0, max).join('')
}
