// why(security): control characters (C0, DEL, C1) are refused so a name cannot render as something else in an agent or terminal.
import { z } from 'zod'

export const NO_CONTROL_CHARS_RE = /^\P{Cc}*$/u

export const PROJECT_NAME_MAX = 200
export const ACTIVITY_LABEL_MAX = 64

const codePoints = (s: string) => [...s].length

export function displayText(max: number, opts: { trim?: boolean } = {}) {
  const base = opts.trim ? z.string().trim() : z.string()
  return base
    .refine((s) => codePoints(s) >= 1, { message: 'must not be empty' })
    .refine((s) => codePoints(s) <= max, { message: `must be at most ${max} characters` })
    .regex(NO_CONTROL_CHARS_RE, 'must not contain control characters')
}

const CONTROL_RUN_RE = /\p{Cc}+/gu

export function cleanDisplayText(s: string, max: number): string {
  const cleaned = String(s ?? '').replace(CONTROL_RUN_RE, ' ').trim()
  return codePoints(cleaned) <= max ? cleaned : [...cleaned].slice(0, max).join('')
}
