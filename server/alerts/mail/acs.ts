import type { MailRoute, OutgoingMail } from './route'
import { MailRefusal } from './refusal'

const API_VERSION = '2023-03-31'
const SCOPE = 'https://communication.azure.com/.default'
const TIMEOUT_MS = 15_000

export type TokenFn = () => Promise<string>
export type FetchFn = typeof fetch

function defaultToken(miClientId: string | undefined): TokenFn {
  return async () => {
    const { DefaultAzureCredential } = await import('@azure/identity')
    const credential = new DefaultAzureCredential(miClientId ? { managedIdentityClientId: miClientId } : {})
    const t = await credential.getToken(SCOPE)
    if (!t?.token) throw new Error('no Azure token for Communication Services')
    return t.token
  }
}

export function acsRoute(opts: { endpoint: string; from: string; miClientId?: string; token?: TokenFn; fetch?: FetchFn }): MailRoute {
  const token = opts.token ?? defaultToken(opts.miClientId)
  const doFetch = opts.fetch ?? fetch
  const endpoint = opts.endpoint.replace(/\/+$/, '')
  return {
    name: 'acs',
    async send(mail: OutgoingMail): Promise<string> {
      let bearer: string
      try {
        bearer = await token()
      } catch (e) {
        throw new MailRefusal('auth', e instanceof Error && e.name ? e.name : 'no Azure token', 'acs')
      }
      let res: Response
      try {
        res = await doFetch(`${endpoint}/emails:send?api-version=${API_VERSION}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            senderAddress: opts.from,
            recipients: { to: [{ address: mail.to }] },
            content: { subject: mail.subject, plainText: mail.text, html: mail.html },
            headers: {
              'List-Unsubscribe': `<${mail.unsubscribeUrl}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
            userEngagementTrackingDisabled: true,
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
      } catch (e) {
        const name = e instanceof Error ? e.name : ''
        throw new MailRefusal('unreachable', name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : name || 'no response', 'acs')
      }
      if (res.status !== 202) {
        let code = ''
        try {
          const j = (await res.json()) as { error?: { code?: string } }
          code = j.error?.code ? ` ${j.error.code}` : ''
        } catch {
          // no body
        }
        // why(provider): 429 and 503 mean "not now" (the mail waits, no try used); 401 and 403 mean the identity cannot send.
        const reason =
          res.status === 429 || res.status === 503
            ? 'temporary'
            : res.status === 401 || res.status === 403
              ? 'auth'
              : /sender|domain|mailfrom/i.test(code)
                ? 'sender'
                : 'message'
        throw new MailRefusal(reason, `HTTP ${res.status}${code}`, 'acs')
      }
      let id: string | null = null
      try {
        id = ((await res.json()) as { id?: string }).id ?? null
      } catch {
        // no body
      }
      return id ?? res.headers.get('operation-location')?.split('/operations/')[1]?.split('?')[0] ?? res.headers.get('operation-id') ?? 'accepted'
    },
  }
}
