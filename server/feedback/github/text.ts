import { FEEDBACK_KIND_LABELS, FEEDBACK_TEXT_MAX, type FeedbackKind } from '../../../shared/schemas/feedback'
import { roleLabel } from '../../../shared/auth/roles'
import { clip, feedbackName } from '../wording'

export const REPLY_LINE = 'To reporter:'
export const KIND_LABEL: Record<FeedbackKind, string> = { wrong: 'bug', idea: 'enhancement' }
export const LABEL_COLOURS: Record<string, string> = { feedback: '5319e7', bug: 'd73a4a', enhancement: 'a2eeef' }

const WRAP = 100
const ZWSP = '\u200b'

export const issueMarker = (id: string): string => `<!-- tokenscope-feedback:${id} -->`
export const messageMarker = (id: string): string => `<!-- tokenscope-message:${id} -->`
// why(security): only the first line counts, and TokenScope writes it, so a marker typed into feedback is never taken for one.
export const hasMarker = (body: string | null | undefined, marker: string): boolean => (body ?? '').split(/\r?\n/)[0] === marker

function wrapLine(line: string): string {
  if (line.length <= WRAP) return line
  const out: string[] = []
  let now = ''
  for (const word of line.split(/(?<= )(?=[^ ])/)) {
    if (now !== '' && (now + word).trimEnd().length > WRAP) {
      out.push(now)
      now = ''
    }
    now += word
  }
  return [...out, now].join('\n')
}

// why(security): GitHub reads no mention, issue number, link or markup inside a code block, and a fence longer than any run of backticks in the text cannot be closed by it.
function asTyped(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text.split(/\r\n|\r|\n/).map(wrapLine).join('\n')}\n${fence}`
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()

export function issueTitle(text: string): string {
  return feedbackName(text)
    .replace(/[@#]/g, `$&${ZWSP}`)
    .replace(/\bGH-(?=\d)/gi, `$&${ZWSP}`)
    .replace(/:\/\//g, `:${ZWSP}//`)
}

export interface IssueFacts {
  id: string
  kind: FeedbackKind
  text: string
  sender: string
  role: string
  pageName: string
  pagePath: string
  version: string
  browser: string
  picture: 'none' | 'no-address' | { url: string }
}

export function issueBody(f: IssueFacts): string {
  const facts = [
    `Kind:    ${FEEDBACK_KIND_LABELS[f.kind]}`,
    `From:    ${oneLine(f.sender)}, ${roleLabel(f.role)}`,
    `Page:    ${oneLine(f.pageName)} (${oneLine(f.pagePath)})`,
    `Version: ${oneLine(f.version)}`,
    `Browser: ${oneLine(f.browser)}`,
  ]
  return [
    issueMarker(f.id),
    asTyped(f.text),
    '',
    asTyped(facts.join('\n')),
    ...(f.picture === 'none'
      ? []
      : ['', f.picture === 'no-address' ? 'There is a picture. An admin can open it in TokenScope.' : `[Open the picture](${f.picture.url}) (sign in to TokenScope; each opening is recorded)`]),
    '',
    `To answer the sender, write a comment whose first line is exactly \`${REPLY_LINE}\`. Every other comment stays here.`,
  ].join('\n')
}

export function commentBody(m: { id: string; fromAdmin: boolean; text: string }): string {
  return [messageMarker(m.id), m.fromAdmin ? 'An admin answered in TokenScope:' : 'The sender wrote back:', '', asTyped(m.text)].join('\n')
}

export function replyIn(body: string | null | undefined): string | null {
  const [first, ...rest] = (body ?? '').split(/\r\n|\r|\n/)
  if (first!.trimEnd() !== REPLY_LINE) return null
  const text = rest.join('\n').replaceAll('\u0000', '').trim()
  return text === '' ? null : clip(text, FEEDBACK_TEXT_MAX)
}
