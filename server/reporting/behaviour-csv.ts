import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import type { PerDeveloperSeries } from '../../shared/reports/per-developer'
import { ACTIVE_DEVELOPERS_NOTE } from '../../shared/reports/per-developer'
import { TIER_BAND_LABELS, type TierExposure } from '../../shared/reports/tier-exposure'

function usd(n: number): string {
  return n.toFixed(2)
}

export function tierExposureToCsv(
  exposure: TierExposure,
  meta: { scopeLabel: string; asOfDate: string | null },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope behavioural exposure · scope=${meta.scopeLabel} · window=${exposure.window.from}..${exposure.window.to} · as_of=${meta.asOfDate ?? 'n/a'}`
    ),
    '# bands come from model_catalog.tier; unclassified and no-model are shown, never folded into economy',
    '# a mix-only provider (Copilot) meters money at DAY grain only — its band spend is 0 and its credits ride the unbanded_spend_usd row',
    'band,provider,spend_usd,consumption,unit,period_start',
  ]
  for (const arm of exposure.providers) {
    if (arm.availability === 'no-data-yet') {
      lines.push(
        `${csvEscape('(no data yet)')},${csvEscape(arm.provider)},,,${csvEscape(arm.unit)},${exposure.window.from}`,
      )
      continue
    }
    if (arm.unbandedSpendUsd > 0) {
      lines.push(
        `${csvEscape('(unbanded — day grain)')},${csvEscape(arm.provider)},${usd(arm.unbandedSpendUsd)},,${csvEscape(arm.unit)},${exposure.window.from}`,
      )
    }
    for (const band of arm.bands) {
      lines.push(
        `${csvEscape(TIER_BAND_LABELS[band.band])},${csvEscape(arm.provider)},${usd(band.spendUsd)},` +
          `${band.consumption === null ? '' : band.consumption},${csvEscape(arm.unit)},${exposure.window.from}`,
      )
    }
    for (const cell of arm.series) {
      lines.push(
        `${csvEscape(TIER_BAND_LABELS[cell.band])},${csvEscape(arm.provider)},${usd(cell.spendUsd)},` +
          `${cell.consumption === null ? '' : cell.consumption},${csvEscape(arm.unit)},${cell.day}`,
      )
    }
  }
  return lines.join('\n') + '\n'
}

export function perDeveloperToCsv(
  series: PerDeveloperSeries,
  meta: { scopeLabel: string; asOfDate: string | null },
): string {
  const pct = (v: number | null) =>
    v === null ? 'n/a' : `${v >= 0 ? '+' : '-'}${(Math.abs(v) * 100).toFixed(1)}%`
  const lines = [
    csvMetaLine(
      `# tokenscope spend per active developer · scope=${meta.scopeLabel} · window=${series.window.from}..${series.window.to} · as_of=${meta.asOfDate ?? 'n/a'}`
    ),
    `# ${ACTIVE_DEVELOPERS_NOTE}`,
  ]
  if (series.deltas) {
    const d = series.deltas
    lines.push(
      `# last ${series.deltaDays}d vs the ${series.deltaDays}d before · per head ${pct(d.perDeveloperUsd.deltaPct)} · active developers ${pct(d.activeDevelopers.deltaPct)} · total spend ${pct(d.totalSpendUsd.deltaPct)}`,
    )
  } else {
    lines.push(
      `# deltas withheld — the window is shorter than the two ${series.deltaDays}-day halves they compare`,
    )
  }
  lines.push('day,spend_usd,active_developers,per_developer_usd')
  for (const p of series.points) {
    lines.push(
      `${p.day},${usd(p.spendUsd)},${p.activeDevelopers},${p.perDeveloperUsd === null ? '' : usd(p.perDeveloperUsd)}`,
    )
  }
  return lines.join('\n') + '\n'
}
