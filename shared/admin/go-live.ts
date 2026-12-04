import { FLOWING_PROVIDER_HOURS, FLOWING_USAGE_MINUTES, agoWords, providerReadWords, type OverviewProviderRead } from './overview'

export interface GoLiveLine {
  key: string
  label: string
  done: boolean
  action: { label: string; to: string } | null
}

export interface GoLiveChecklist {
  lines: GoLiveLine[]
  done: number
  total: number
}

export interface GoLiveFacts {
  nowIso: string
  regionId: string | null
  platform: boolean
  providers: ReadonlyArray<OverviewProviderRead>
  usageLastSeen: string | null
  businessUnits: number
  peopleWithoutUnit: number
  financeCodes: { inUse: boolean; missing: number }
  rateCardsInForce: number
  activeProjects: number
  activeProjectsWithoutBudget: number
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-AU')} ${n === 1 ? one : many}`
}

function providerFresh(p: OverviewProviderRead, nowIso: string): boolean {
  return p.lastGoodRead != null && Date.parse(nowIso) - Date.parse(p.lastGoodRead) <= FLOWING_PROVIDER_HOURS * 3_600_000
}

// why(invariant): every line is read from data the Overview already loads (provider pulls, device usage, units, finance codes, rate cards, project budgets), so the checklist can never disagree with the health figures beside it.
export function goLiveChecklist(f: GoLiveFacts): GoLiveChecklist {
  const lines: GoLiveLine[] = []
  const fix = (to: string, label = 'Fix') => ({ label, to })

  if (f.providers.length === 0) {
    lines.push({ key: 'providers', label: 'No AI provider is sending usage yet', done: false, action: fix('/admin/reconciliation', 'Connect') })
  }
  for (const p of f.providers) {
    const ok = providerFresh(p, f.nowIso)
    lines.push({
      key: `provider-${p.provider}`,
      label: ok ? `${p.label} connected and pulling` : `${p.label}: ${providerReadWords(p, f.nowIso)}`,
      done: ok,
      action: ok ? null : fix('/admin/reconciliation'),
    })
  }

  const regionPage = f.regionId && !f.platform ? `/admin/regions/${f.regionId}` : '/admin/regions'
  const unitsOk = f.businessUnits > 0 && f.peopleWithoutUnit === 0
  lines.push({
    key: 'business-units',
    label: f.businessUnits === 0
      ? 'No Business Units yet'
      : f.peopleWithoutUnit > 0
        ? `${plural(f.peopleWithoutUnit, 'person has', 'people have')} no Business Unit`
        : 'Everyone is in a Business Unit',
    done: unitsOk,
    action: unitsOk ? null : fix(f.businessUnits > 0 && f.platform ? '/admin/org-setup' : regionPage),
  })

  if (f.financeCodes.inUse) {
    const ok = f.financeCodes.missing === 0
    lines.push({
      key: 'finance-codes',
      label: ok ? 'Every Business Unit has a finance code' : `${plural(f.financeCodes.missing, 'Business Unit has', 'Business Units have')} no finance code`,
      done: ok,
      action: ok ? null : fix(regionPage),
    })
  }

  const usageMins = f.usageLastSeen == null ? null : (Date.parse(f.nowIso) - Date.parse(f.usageLastSeen)) / 60_000
  const devicesOk = usageMins != null && usageMins <= FLOWING_USAGE_MINUTES
  lines.push({
    key: 'devices',
    label: f.usageLastSeen == null
      ? 'No device has sent usage yet'
      : devicesOk
        ? 'Devices sending usage'
        : `Last device usage ${agoWords(f.usageLastSeen, f.nowIso)}`,
    done: devicesOk,
    action: devicesOk ? null : fix('/admin/instances'),
  })

  const ratesOk = f.rateCardsInForce > 0
  lines.push({
    key: 'rate-card',
    label: ratesOk ? 'Rate card in force' : 'No rate card in force',
    done: ratesOk,
    action: ratesOk ? null : fix('/admin/rate-cards'),
  })

  const budgetsOk = f.activeProjects > 0 && f.activeProjectsWithoutBudget === 0
  lines.push({
    key: 'budgets',
    label: f.activeProjects === 0
      ? 'No active projects yet'
      : f.activeProjectsWithoutBudget > 0
        ? `${plural(f.activeProjectsWithoutBudget, 'active project has', 'active projects have')} no budget`
        : 'Every active project has a budget',
    done: budgetsOk,
    action: budgetsOk ? null : fix(f.activeProjects === 0 ? '/admin/projects' : `/admin/projects?status=active&budget=none${f.platform ? '&region=all' : ''}`),
  })

  const done = lines.filter((l) => l.done).length
  return { lines, done, total: lines.length }
}
