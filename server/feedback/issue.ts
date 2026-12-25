import { FEEDBACK_KIND_LABELS, type FeedbackKind } from '../../shared/schemas/feedback'
import { feedbackName } from './wording'

export const REMOVED = '[removed]'

const EMAIL = /[\p{L}\p{N}\p{M}._%+'~-]+(?:@|%40)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function nameForms(name: string): string[] {
  // why(security): a directory adds a place or a firm, "Priya Iyer (AU)", and the person writes the name without it.
  const bare = name.replace(/\([^()]*\)/g, ' ').trim()
  return bare === '' || bare === name.trim() ? formsOf(name) : [...formsOf(name), ...formsOf(bare)]
}

function formsOf(name: string): string[] {
  const words = name.normalize('NFC').trim().split(/\s+/).filter((w) => w !== '')
  if (words.length === 0) return []
  const plain = words.join(' ')
  const comma = plain.indexOf(', ')
  if (comma > 0) return [plain, `${plain.slice(comma + 2)} ${plain.slice(0, comma)}`]
  return words.length > 1 ? [plain, `${words.at(-1)}, ${words.slice(0, -1).join(' ')}`] : [plain]
}

export function redactSender(text: string, senderName: string): string {
  let out = text.normalize('NFC').replace(EMAIL, REMOVED)
  for (const form of nameForms(senderName)) {
    const spaced = form.split(' ').map(escapeRe).join('\\s+')
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${spaced}(?![\\p{L}\\p{N}])`, 'giu'), REMOVED)
  }
  return out
}

export interface IssueSource {
  kind: FeedbackKind
  text: string
  pageName: string
  pagePath: string
  appVersion: string
  senderName: string
  adminUrl: string
}

export function issueDraft(repository: string, f: IssueSource): { repository: string; title: string; body: string } {
  const clean = (s: string) => redactSender(s, f.senderName)
  // why(security): the text is cleaned before its first line is cut, so a cut never leaves half a name or address behind.
  const text = clean(f.text)
  return {
    repository,
    title: feedbackName(text),
    body: [
      text,
      '',
      `${FEEDBACK_KIND_LABELS[f.kind]} · ${clean(f.pageName)} (${clean(f.pagePath)}) · version ${f.appVersion}`,
      `Open in TokenScope, for admins: ${f.adminUrl}`,
    ].join('\n'),
  }
}

export function cleanRepository(raw: string): string | null {
  const repo = raw.replace(/\.git$/i, '')
  // why(invariant): an address the browser would rewrite (dots, a default port) is not the one the admin read.
  return URL.canParse(repo) && new URL(repo).href === repo && new URL(repo).pathname.split('/').length === 3 ? repo : null
}

// why(security): the saved address is rebuilt from the set repository, so nothing else of what was pasted is kept.
export function issueInRepository(repository: string, raw: string): string | null {
  if (!URL.canParse(raw) || /[?#\\\s]/.test(raw)) return null
  const url = new URL(raw)
  const repo = new URL(repository)
  if (url.protocol !== 'https:' || url.host !== repo.host || url.username !== '' || url.password !== '') return null
  const m = /^(\/[^/]+\/[^/]+)\/issues\/([1-9]\d{0,14})$/.exec(url.pathname)
  if (!m || m[1]!.toLowerCase() !== repo.pathname.toLowerCase()) return null
  return `${repository}/issues/${m[2]}`
}
