import { fmtUsd, fmtPct } from '../../../composables/useFormat'
import type { CompositionDelta } from './weekly-lanes'

const dir = (v: number) => (v >= 0 ? 'up' : 'down')

// why(invariant): a change is only shown when it compares two real figures; two zeros, or a share that did not move by a tenth of a point, say nothing about change.
export function compositionDeltaText(d: CompositionDelta | null): string | null {
  if (!d) return null
  if (d.nonCodeAvgWeekUsd <= 0) {
    return d.nonCodePriorAvgWeekUsd > 0
      ? `Other AI surfaces: none recorded, down from ${fmtUsd(d.nonCodePriorAvgWeekUsd)}/wk`
      : 'All of it is coding tools in this period. Other AI surfaces: none recorded.'
  }
  const mom = d.nonCodeMomPct == null ? '' : `, ${dir(d.nonCodeMomPct)} ${fmtPct(Math.abs(d.nonCodeMomPct))} MoM`
  const pts =
    d.nonCodeShareDeltaPts == null || Math.abs(d.nonCodeShareDeltaPts) * 100 < 0.05
      ? ''
      : `, ${dir(d.nonCodeShareDeltaPts)} ${(Math.abs(d.nonCodeShareDeltaPts) * 100).toFixed(1)} pts`
  return `Non-Code surfaces ${fmtUsd(d.nonCodeAvgWeekUsd)}/wk${mom} · share ${fmtPct(d.nonCodeSharePct)}${pts}`
}
