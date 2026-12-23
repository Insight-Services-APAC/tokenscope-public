import { ALERT_KINDS } from './kinds'
import type { AlertListLine } from './menus'
import type { OPS_ALERT_CONDITION } from '../ops-alert/conditions'
import { workerLabel } from '../workers/worker-labels'

export type HealthAlertFacts = Pick<AlertListLine, 'kind' | 'label' | 'line' | 'facts' | 'teammateId'>

export const ADMIN_HEALTH_KINDS: readonly string[] = ALERT_KINDS.filter(
  (k) => k.output === 'page' && k.menu === 'admin-diagnostics',
).map((k) => k.kind)

type FixedCondition = (typeof OPS_ALERT_CONDITION)[keyof typeof OPS_ALERT_CONDITION]

export const OPS_CONDITION_SENTENCES: Readonly<Record<FixedCondition, (count: number | null) => string>> = {
  'telemetry-read': () => 'TokenScope cannot read the usage that devices send.',
  'attribution-stall': () => 'Usage stopped reaching reports.',
  'worker-fleet': (n) =>
    n !== null && n > 0
      ? `${n} scheduled job${n === 1 ? ' is' : 's are'} failing.`
      : 'Several scheduled jobs are failing.',
  'probe-network': () => 'TokenScope cannot reach one of the services it depends on.',
  'worker-duration': () => 'A scheduled job is taking far longer than it should.',
  'telemetry-cap': () => 'Device usage is close to the daily intake limit.',
  'channel-test': () => 'A test alert was sent to check that paging works.',
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function daysBehind(facts: Record<string, unknown>): string | null {
  const hours = num(facts.gap_hours)
  if (hours === null) return null
  const days = Math.floor(hours / 24)
  if (days >= 1) return `${days} day${days === 1 ? '' : 's'} behind`
  const h = Math.max(1, Math.round(hours))
  return `${h} hour${h === 1 ? '' : 's'} behind`
}

export interface DeviceParts {
  owner: string
  firstName: string
  device: string | null
  behind: string | null
}

const DEVICE_LINE = /^(.+?)'s device (.+?) is sending usage that is not reaching reports/

export function deviceParts(l: Pick<AlertListLine, 'line' | 'facts'>): DeviceParts {
  const m = DEVICE_LINE.exec(l.line)
  const email = str(l.facts.teammate)
  const owner = m?.[1]?.trim() || email || 'Someone'
  const first = owner.includes('@') ? owner.split('@')[0]!.split(/[._-]/)[0]! : owner.split(/\s+/)[0]!
  return {
    owner,
    firstName: first ? first.charAt(0).toUpperCase() + first.slice(1) : 'them',
    device: m?.[2]?.trim() || null,
    behind: daysBehind(l.facts),
  }
}

export function isDeviceAlert(l: Pick<AlertListLine, 'kind'>): boolean {
  return l.kind === 'attribution-gap'
}

function opsSentence(l: HealthAlertFacts): string | null {
  const key = str(l.facts.condition)
  if (!key) return null
  const count = num(l.facts.count)
  if (Object.hasOwn(OPS_CONDITION_SENTENCES, key)) {
    return OPS_CONDITION_SENTENCES[key as FixedCondition](count)
  }
  if (key.startsWith('worker:')) {
    const name = key.slice('worker:'.length)
    const title = workerLabel(name)?.title
    if (str(l.facts.reason) === 'worker-partly-failing')
      return `${title ?? 'A scheduled job'} still runs, but part of its work keeps failing.`
    return title ? `${title} has failed repeatedly.` : 'A scheduled job has failed repeatedly.'
  }
  return null
}

export function healthAlertSentence(l: HealthAlertFacts): string {
  switch (l.kind) {
    case 'attribution-gap': {
      const p = deviceParts(l)
      const who = p.device ? `${p.owner}'s device ${p.device}` : `A device of ${p.owner}`
      return `${who} is sending usage that is not reaching reports${p.behind ? `, ${p.behind}` : ''}.`
    }
    case 'ops-alert':
      return opsSentence(l) ?? l.label
    case 'read-path-stale':
      return 'TokenScope has stopped reading the usage that devices send.'
    case 'joiner-selection-cap': {
      const cap = num(l.facts.cap)
      return cap !== null
        ? `There are more devices than one run can read (${cap} per run), so the rest wait longer.`
        : 'There are more devices than one run can read, so the rest wait longer.'
    }
    case 'm365-report-changed':
      return 'Microsoft changed the shape of a Copilot report. TokenScope kept the last good figures and stopped reading it.'
    default:
      return l.label
  }
}

export interface HealthPartition<T> {
  devices: T[]
  service: T[]
  resolved: T[]
}

export function partitionHealthAlerts<T extends Pick<AlertListLine, 'kind' | 'clearedAt'>>(lines: readonly T[]): HealthPartition<T> {
  const out: HealthPartition<T> = { devices: [], service: [], resolved: [] }
  for (const l of lines) {
    if (l.clearedAt) out.resolved.push(l)
    else if (isDeviceAlert(l)) out.devices.push(l)
    else out.service.push(l)
  }
  return out
}
