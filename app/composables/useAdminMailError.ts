import { apiErrorDetail } from './useApiError'

export const MAIL_MISSING_LABELS: Record<string, string> = {
  smtpHost: 'relay host',
  smtpUsername: 'user name',
  password: 'password',
  stopLinkSecret: 'stop link secret',
  passwordForOtherRelay: 'relay password (it was set for a different relay host, port or user name; set it again in Secrets)',
  appPublicOrigin: 'public address of this TokenScope',
}

export function mailMissingLabel(name: string): string {
  return MAIL_MISSING_LABELS[name] ?? name
}

export function adminMailErrorText(err: unknown, fallback: string): string {
  const e = err as { data?: { data?: { reason?: string }; reason?: string } } | null | undefined
  const reason = e?.data?.data?.reason ?? e?.data?.reason
  if (reason === 'persona-override') return 'Not available while viewing as another person.'
  return apiErrorDetail(err, fallback)
}
