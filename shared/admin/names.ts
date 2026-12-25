import { deviceToolName } from '../schemas/device-name'
import { UNASSIGNED_REGION_CODE, UNPLACED_UNIT_CODE } from '../placement/holding-nodes'

export const NOT_IN_A_REGION = 'Not in a region'
export const UNPLACED_UNIT_NAME = 'Unplaced'

export const NONE_LABEL = 'None'

const FORMATTER_EMPTY = '—'

export function blankIfEmpty(text: string): string {
  return text === FORMATTER_EMPTY ? '' : text
}

const ACRONYMS = new Set([
  'it', 'hr', 'ai', 'us', 'uk', 'eu', 'apac', 'emea', 'amer', 'latam', 'anz', 'api', 'qa', 'sre', 'cto', 'cfo', 'ceo',
  'aws', 'gcp', 'sap', 'crm', 'erp', 'bu', 'pm', 'pmo', 'ui', 'ux', 'sql', 'nz', 'au', 'sg',
])

function words(code: string): string[] {
  return code
    .replace(/^_+|_+$/g, '')
    .split(/[\s_-]+/)
    .filter((w) => w !== '')
}

export function humaniseCodeTitle(code: string): string {
  return words(code)
    .map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join(' ')
}

export function humaniseCodeSentence(code: string): string {
  const w = words(code)
  return w
    .map((x, i) => (ACRONYMS.has(x.toLowerCase()) ? x.toUpperCase() : i === 0 ? x.charAt(0).toUpperCase() + x.slice(1).toLowerCase() : x.toLowerCase()))
    .join(' ')
}

export function looksLikeCode(s: string): boolean {
  const t = s.trim()
  return /^__.+__$/.test(t) || /^[a-z0-9]+([-_][a-z0-9]+)*$/.test(t)
}

interface RegionLike {
  code: string
  display_name?: string | null
}

export function regionName(r: RegionLike): string {
  if (r.code === UNASSIGNED_REGION_CODE) return NOT_IN_A_REGION
  const name = r.display_name?.trim() ?? ''
  if (name !== '' && name !== r.code) return looksLikeCode(name) ? humaniseCodeTitle(name) : name
  return humaniseCodeTitle(r.code)
}

interface UnitLike {
  code: string
  display_name?: string | null
}

export function unitName(u: UnitLike): string {
  if (u.code === UNPLACED_UNIT_CODE) return UNPLACED_UNIT_NAME
  const name = u.display_name?.trim() ?? ''
  if (name !== '' && name !== u.code) return name
  return humaniseCodeTitle(u.code)
}

const REGION_CODE_ADDRESSABLE = /^[a-z0-9][a-z0-9-]{0,39}$/

export function regionPath(r: { id: string; code: string }): string {
  return REGION_CODE_ADDRESSABLE.test(r.code) ? `/admin/regions/${r.code}` : `/admin/regions/${r.id}`
}

export function activityTagLabel(label: string): string {
  const t = label.trim()
  return looksLikeCode(t) ? humaniseCodeSentence(t) : t
}

export function platformName(clientPlatform: string | null | undefined): string | null {
  const os = (clientPlatform ?? '').split('-')[0]?.toLowerCase()
  if (os === 'win32') return 'Windows'
  if (os === 'darwin') return 'Mac'
  if (os === 'linux') return 'Linux'
  return null
}

export function firstName(displayName: string | null | undefined, email: string): string {
  const fromName = (displayName ?? '').trim().split(/\s+/)[0]
  if (fromName) return fromName
  const local = (email.split('@')[0] ?? '').split(/[._-]/)[0] ?? ''
  return local ? local.charAt(0).toUpperCase() + local.slice(1) : email
}

export function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}'` : `${name}'s`
}

export function deviceFriendlyName(d: {
  display_name?: string | null
  tool: string
  client_platform?: string | null
  teammate_display_name?: string | null
  teammate_email: string
}): string {
  const named = d.display_name?.trim()
  if (named) return named
  const base = `${possessive(firstName(d.teammate_display_name, d.teammate_email))} ${deviceToolName(d.tool)}`
  const platform = platformName(d.client_platform)
  return platform ? `${base}, ${platform}` : base
}
