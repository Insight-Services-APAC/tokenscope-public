export interface WorkerLabel {
  title: string
  summary: string
}

export const WORKER_LABELS: Readonly<Record<string, WorkerLabel>> = Object.freeze({
  'analytics-poll': {
    title: 'Anthropic usage',
    summary: 'Reads each day\'s Claude usage and cost from the Anthropic admin API. Off, the Claude bill stops updating.',
  },
  'placement-sync': {
    title: 'Place people with a bill',
    summary: 'Creates accounts for people who have spend but no account yet, and puts them in a Business Unit.',
  },
  'region-reenrichment': {
    title: 'Region repair',
    summary: 'Re-checks the region of people whose region was unknown when their spend first arrived.',
  },
  'placement-check': {
    title: 'Directory placement check',
    summary: 'Reads the company directory on a schedule and checks that each person sits in the right Business Unit.',
  },
  'm365-credits-pull': {
    title: 'Microsoft 365 Copilot credits',
    summary: 'Reads Microsoft 365 Copilot credits for the whole company, then raises overage and prepaid run-out alerts.',
  },
  'm365-people-pull': {
    title: 'Microsoft 365 Copilot per person',
    summary: 'Reads Microsoft 365 Copilot credits per person and the spending limits people fall under.',
  },
  'm365-seats-read': {
    title: 'Microsoft 365 Copilot seats',
    summary: 'Reads who has a Microsoft 365 Copilot seat and when each person last used it.',
  },
  'agent-cost-pull': {
    title: 'Agent run cost',
    summary: 'Reads the daily cloud cost export and stores what each tagged agent cost per day. Does nothing until an export is set up.',
  },
  'rate-refresh': {
    title: 'List price refresh',
    summary: 'Reads the public model price file and keeps the organisation rate cards at list price. Never changes a price a person set.',
  },
  'privileged-identity-cleanup': {
    title: 'Excluded accounts check',
    summary: 'Finds people the directory-exclusion rules say should not be counted. Reports only unless an admin applies it.',
  },
  'pending-placement-gc': {
    title: 'Tidy held bills',
    summary: 'Removes held bills that were already placed and are past the 90-day retention window.',
  },
  'azure-monitor-read': {
    title: 'Device usage reader',
    summary: 'Reads the usage devices send through Azure Monitor and joins it to people. Off, device usage stops reaching reports.',
  },
  'mitigation-query': {
    title: 'Mitigation check',
    summary: 'Re-checks active spend mitigations against current spend.',
  },
  'reconciliation': {
    title: 'Device usage against the bill',
    summary: 'Compares what devices reported with what Anthropic billed and lists usage that has no project.',
  },
  'reconciliation-gap': {
    title: 'Bill gap alert',
    summary: 'Raises an alert when device usage and the Anthropic bill drift apart by more than the agreed margin.',
  },
  'reconciliation-sync': {
    title: 'Provider bills',
    summary: 'Pulls the bill from each connected provider (Anthropic and GitHub) and records it for reconciling.',
  },
  'openai-workspace-sync': {
    title: 'OpenAI workspace usage',
    summary: 'Refreshes recent closed days of OpenAI usage and matches workspace members to TokenScope teammates.',
  },
  'identity-sync': {
    title: 'Provider seats and people',
    summary: 'Matches provider accounts (GitHub today) to people in the directory.',
  },
  'usage-reconciliation': {
    title: 'Usage the devices missed',
    summary: 'Compares the provider\'s per-person usage with what devices reported and records the gap so it can be assigned.',
  },
  'reconciliation-backfill': {
    title: 'Historical bill pull',
    summary: 'Works through the queue of older periods an admin asked to be pulled from a provider.',
  },
  'telemetry-recovery': {
    title: 'Late device usage',
    summary: 'Re-reads days where device usage arrived late, one device and day at a time, so reports catch up.',
  },
  'copilot-pool-bill': {
    title: 'Copilot bill',
    summary: 'Reads the GitHub enterprise billing report and records the pooled Copilot charge for each Business Unit.',
  },
  'budget-ending': {
    title: 'Budget ending reminders',
    summary: "Warns a project's managers when its last budget is about to end and nothing follows it.",
  },
  'ending-soon': {
    title: 'Project ending reminders',
    summary: 'Warns people on a project that is close to its end date.',
  },
  'usage-assignments': {
    title: 'Assignment reminders',
    summary: 'Lapses waiting assignments after 30 days and reminds the assigner to confirm open ones.',
  },
  'session-gc': {
    title: 'Expired device sign-ins',
    summary: 'Removes expired device session records.',
  },
  'soft-purge': {
    title: 'Retention clean-up',
    summary: 'Permanently removes rows that passed their deletion retention period.',
  },
  'archive-ledger': {
    title: 'Archive old usage',
    summary: 'Moves cold usage records to archive storage. Not switched on.',
  },
  'archive-provider-lane': {
    title: 'Archive old provider bills',
    summary: 'Checks each month past the retention window and records whether it is ready to retire. Retiring stays off until it is switched on.',
  },
  'aggregate-rollup': {
    title: 'Daily usage totals',
    summary: 'Builds the per-day totals the consumption reports read. Off, those reports go stale.',
  },
  'usage-rollup': {
    title: 'Regional usage totals',
    summary: 'Builds the per-day totals the regional reports read. Off, those reports go stale.',
  },
  'velocity-watch': {
    title: 'Fast-rising spend',
    summary: 'Flags people whose weekly usage is well above their recent average.',
  },
  'connector-health': {
    title: 'Sync conflicts',
    summary: 'Turns sync conflicts from connected systems into items an admin can resolve.',
  },
  'budget-alert': {
    title: 'Budget alerts',
    summary: 'Compares Claude and Copilot spend with each allocation and raises an item when one is over.',
  },
  'alert-mail': {
    title: 'Alert emails',
    summary: 'Sends the alert emails people opted into, when mail is set up. Also carries feedback to and from GitHub, when that is turned on.',
  },
  'finops-levers': {
    title: 'FinOps savings snapshot',
    summary: 'Records what each person and project could save, by lever, for the last settled day.',
  },
  'went-silent': {
    title: 'Silent device check',
    summary: 'Tells a person when a device that was sending usage has gone quiet.',
  },
  'read-path-health': {
    title: 'Usage reader watch',
    summary: 'Alerts admins when the device usage reader has stalled while devices are still sending.',
  },
  'attribution-gap': {
    title: 'Devices falling behind',
    summary: 'Alerts admins when a device is sending usage that is days behind in reaching reports.',
  },
  'heartbeat-coverage': {
    title: 'Unverified usage check',
    summary: 'Marks usage from devices that have not checked in. Informational: it never revokes anything.',
  },
  'governance-key-backfill': {
    title: 'Provider links on old bills',
    summary: 'Fills in which provider organisation older bill rows belong to, and sets aside any it cannot work out.',
  },
  'governance-recompute': {
    title: 'Chargeable flag refresh',
    summary: 'Re-works which spend is chargeable after a provider organisation\'s billing setting changes.',
  },
  'github-coverage-sweep': {
    title: 'GitHub coverage check',
    summary: 'Checks that every organisation in a GitHub enterprise is connected, and alerts when one is not.',
  },
  'provider-transform': {
    title: 'Provider usage detail',
    summary: 'Turns raw provider bill data into the per-person, per-day, per-model detail reports read.',
  },
  'ops-alert': {
    title: 'Operator paging',
    summary: 'Checks the service\'s own health conditions and pages the operator when one persists.',
  },
})

export function workerLabel(name: string): WorkerLabel | null {
  return Object.hasOwn(WORKER_LABELS, name) ? WORKER_LABELS[name]! : null
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function every(n: number, unit: string): string {
  return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`
}

function hhmm(h: number, m: number): string {
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

export function describeCron(cron: string | null | undefined): string | null {
  if (!cron) return null
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5) return null
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string]
  if (mon !== '*') return null
  const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : null)
  const step = (s: string) => {
    const m = /^\*\/(\d+)$/.exec(s)
    return m ? Number(m[1]) : null
  }

  if (dom === '*' && dow === '*') {
    if (hour === '*') {
      const s = step(min)
      if (s !== null) return `${every(s, 'minute')}`
      if (/^\d+(,\d+)+$/.test(min)) {
        const parts = min.split(',').map(Number)
        const gaps = parts.slice(1).map((p, i) => p - parts[i]!)
        if (gaps.every((g) => g === gaps[0])) return `Every ${gaps[0]} minutes`
        return 'Four times an hour'
      }
      if (num(min) !== null) return 'Every hour'
      return null
    }
    const hs = step(hour)
    if (hs !== null && num(min) !== null) return hs === 1 ? 'Every hour' : `Every ${hs} hours`
    if (num(hour) !== null && num(min) !== null) return `Daily at ${hhmm(num(hour)!, num(min)!)} UTC`
    return null
  }
  if (dom !== '*' && dow === '*' && num(dom) !== null && num(hour) !== null && num(min) !== null) {
    const d = num(dom)!
    const nth = d === 1 ? '1st' : d === 2 ? '2nd' : d === 3 ? '3rd' : `${d}th`
    return `Monthly on the ${nth} at ${hhmm(num(hour)!, num(min)!)} UTC`
  }
  if (dom === '*' && num(dow) !== null && num(dow)! >= 0 && num(dow)! <= 6 && num(hour) !== null && num(min) !== null) {
    return `Weekly on ${WEEKDAYS[num(dow)!]} at ${hhmm(num(hour)!, num(min)!)} UTC`
  }
  return null
}

export function scheduleInWords(cron: string | null | undefined): string {
  return describeCron(cron) ?? (cron ? `On schedule (${cron})` : 'Not scheduled')
}
