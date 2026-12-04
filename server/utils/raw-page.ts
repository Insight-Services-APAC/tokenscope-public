export const MAX_ERROR_BODY_CHARS = 4000

export interface RawPageOk {
  ok: true
  status: number
  body: unknown
}

export interface RawPageErr {
  ok: false
  status: number
  bodyText: string
  truncated: boolean
}

export type RawPage = RawPageOk | RawPageErr

// why(security): no length floor; every non-empty secret is removed, an empty one is skipped because it matches everywhere.
export function scrubSecrets(text: string, secrets: ReadonlyArray<string | undefined | null>): string {
  let out = text
  for (const s of secrets) {
    if (!s) continue
    for (const form of new Set([s, xmlEscape(s)])) out = out.split(form).join('<redacted-credential>')
  }
  return out
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function cap(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_ERROR_BODY_CHARS) return { text, truncated: false }
  return { text: text.slice(0, MAX_ERROR_BODY_CHARS), truncated: true }
}

export function errorPageFrom(
  status: number,
  text: string,
  secrets: ReadonlyArray<string | undefined | null> = [],
): RawPageErr {
  const capped = cap(scrubSecrets(text, secrets))
  return { ok: false, status, bodyText: capped.text, truncated: capped.truncated }
}

export async function readRawPage(
  res: Response,
  opts: { secrets?: ReadonlyArray<string | undefined | null> } = {},
): Promise<RawPage> {
  const secrets = opts.secrets ?? []
  if (!res.ok) {
    const raw = await res.text().catch(() => '<body could not be read>')
    return errorPageFrom(res.status, raw, secrets)
  }
  const raw = await res.text().catch(() => '')
  try {
    return { ok: true, status: res.status, body: JSON.parse(raw) as unknown }
  } catch {
    const { text, truncated } = cap(scrubSecrets(raw, secrets))
    return {
      ok: false,
      status: res.status,
      bodyText: `HTTP ${res.status} but the body is not JSON: ${text}`,
      truncated,
    }
  }
}

export function paramPairsOf(url: string): Array<[string, string]> {
  return [...new URL(url).searchParams.entries()]
}

// why(security): never the query, which can carry a login.
export function pathOf(url: string): string {
  return new URL(url).pathname
}
