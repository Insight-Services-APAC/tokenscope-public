import { z } from 'zod'

export const TOPUP_WARN_DEFAULT_USD = 50_000
export const TOPUP_WARN_ENV = 'NUXT_TOPUP_WARN_USD'
export const TOPUP_WARN_MAX_USD = 1_000_000
export const TopupWarnUsdSchema = z.number().int().min(1).max(TOPUP_WARN_MAX_USD)
export const AcknowledgedWarning = z.string().max(600).optional()

export const GRACE_HOURS_USUAL_MAX = 168
export const WARN_DAYS_USUAL_MAX = 90
// why(invariant): not a choice but a runaway guard, ten years; the columns are 32-bit integers and the date maths must stay in range.
export const GRACE_HOURS_HARD_MAX = 24 * 3650
export const WARN_DAYS_HARD_MAX = 3650

export const SEND_NO_ACCESS_WARNING = 'They cannot open this page. They will see only this note.'

export function formatUsd(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`
}

export function capsOverPoolWarning(capsUsd: number, poolUsd: number): string | null {
  if (!(capsUsd > poolUsd)) return null
  return `These caps add up to ${formatUsd(capsUsd)}, more than the project budget of ${formatUsd(poolUsd)}, so the budget would be used up before every cap is reached.`
}

export function topupWarning(amountUsd: number, warnAboveUsd: number): string | null {
  if (!(amountUsd > warnAboveUsd)) return null
  return `This top-up is ${formatUsd(amountUsd)}. Check the amount.`
}

function days(hours: number): string {
  const d = Math.round((hours / 24) * 10) / 10
  return `${d} ${d === 1 ? 'day' : 'days'}`
}

export function graceHoursWarning(hours: number): string | null {
  if (!(hours > GRACE_HOURS_USUAL_MAX)) return null
  return `Spend can arrive for ${days(hours)} after a project ends.`
}

export function warnDaysWarning(n: number): string | null {
  if (!(n > WARN_DAYS_USUAL_MAX)) return null
  return `People on a project will be warned ${n} days before it ends, longer than the usual ${WARN_DAYS_USUAL_MAX}.`
}

export function overrideSentence(who: string, choice: string, warning: string): string {
  return `${who} chose ${choice} after seeing this warning: "${warning}"`
}

export const LifecycleBody = z.object({
  grace_hours: z.number().int().min(0).max(GRACE_HOURS_HARD_MAX),
  warn_days: z.number().int().min(1).max(WARN_DAYS_HARD_MAX),
  acknowledged_warning: AcknowledgedWarning,
})

export function lifecycleWarnings(graceHours: number, warnDays: number): string | null {
  const parts = [graceHoursWarning(graceHours), warnDaysWarning(warnDays)].filter((w): w is string => w !== null)
  return parts.length > 0 ? parts.join(' ') : null
}
