export interface AdminSettableSecret {
  name: string
  usedFor: string
  generatable: boolean
  minLength: number
  rotateWarning: string | null
}

export const ADMIN_SETTABLE_SECRETS: readonly AdminSettableSecret[] = [
  {
    name: 'mail-smtp-password',
    usedFor: 'The password of the mail relay account that sends alert email',
    generatable: false,
    minLength: 1,
    rotateWarning: null,
  },
  {
    name: 'mail-stop-link-secret',
    usedFor: 'Signs the stop links in alert email',
    generatable: true,
    minLength: 32,
    rotateWarning:
      'Stop links in emails already delivered stop working. Emails still waiting to be sent get new links, and so does every email sent from now on.',
  },
]

export function adminSecret(name: string): AdminSettableSecret | null {
  return ADMIN_SETTABLE_SECRETS.find((s) => s.name === name) ?? null
}

export type AdminSecretName = 'mail-smtp-password' | 'mail-stop-link-secret'
