import { FEEDBACK_NAME_MAX } from '../../shared/schemas/feedback'
import { firstName } from '../../shared/admin/names'

const ANSWER_LINES = 3
const ANSWER_CHARS = 240

export function clip(s: string, max: number): string {
  const chars = Array.from(s)
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('').trimEnd()}…`
}

export function feedbackName(text: string): string {
  return clip(text.trim().split(/\r\n|\r|\n/)[0]!.trim(), FEEDBACK_NAME_MAX)
}

export function answerStart(text: string): string {
  const lines = text.split(/\r\n|\r|\n/).filter((l) => l.trim() !== '')
  return clip(lines.slice(0, ANSWER_LINES).join('\n'), ANSWER_CHARS)
}

export function givenName(displayName: string): string {
  const first = firstName(displayName, displayName)
  return first.endsWith(',') ? displayName : first
}

const BROWSERS: ReadonlyArray<[RegExp, string]> = [
  [/\bEdg(?:A|iOS)?\/(\d+)/, 'Edge'],
  [/\bOPR\/(\d+)/, 'Opera'],
  [/\bSamsungBrowser\/(\d+)/, 'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\/(\d+)/, 'Firefox'],
  [/\b(?:Chrome|CriOS)\/(\d+)/, 'Chrome'],
  [/\bVersion\/(\d+)\S* (?:Mobile\/\S+ )?Safari\//, 'Safari'],
]

export function browserName(userAgent: string | undefined): string {
  for (const [re, name] of BROWSERS) {
    const m = re.exec(userAgent ?? '')
    if (m) return `${name} ${m[1]}`
  }
  return 'Unknown browser'
}
