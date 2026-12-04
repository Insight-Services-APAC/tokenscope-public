import { z } from 'zod'

export const MAIL_ROUTES = ['off', 'smtp', 'acs'] as const
export type MailRouteSetting = (typeof MAIL_ROUTES)[number]

export const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

// why(security): only Azure Communication Services hosts are accepted, or an admin could send the Azure token to a server of their choosing.
export function acsEndpointOrigin(raw: string): string | null {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return null
  if (u.pathname !== '/' && u.pathname !== '') return null
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+communication\.azure\.(?:com|us|cn)$/.test(u.hostname)) return null
  return u.origin
}

export interface MailSettings {
  route: MailRouteSetting
  smtpHost: string
  smtpPort: 587 | 465
  smtpUsername: string
  acsEndpoint: string
  fromAddress: string
  fromName: string
  dailyLimit: number | null
  summaryHourUtc: number
  weeklyDay: number
}

const text = (max: number) => z.string().trim().max(max)

export const MailSettingsBody = z
  .object({
    route: z.enum(MAIL_ROUTES),
    smtpHost: text(253).refine((v) => v === '' || HOST_NAME.test(v.toLowerCase()), 'Enter a host name, not a web address'),
    smtpPort: z.union([z.literal(587), z.literal(465)]),
    smtpUsername: text(256),
    acsEndpoint: text(300).refine(
      (v) => v === '' || acsEndpointOrigin(v) !== null,
      'Enter the https address of the Communication Services resource, like https://name.communication.azure.com',
    ),
    fromAddress: text(254).refine((v) => v === '' || /^[^\s@]+@[^\s@]+$/.test(v), 'Enter an email address'),
    // why(security): a sender name with a line break could split a mail header.
    fromName: text(120).refine((v) => ![...v].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127), 'The sender name cannot contain line breaks or control characters'),
    dailyLimit: z.number().int().min(1).max(100_000).nullable(),
    summaryHourUtc: z.number().int().min(0).max(23),
    weeklyDay: z.number().int().min(0).max(6),
  })
  .strict()
