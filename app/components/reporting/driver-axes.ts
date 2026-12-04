import { SPLIT_AXES, type SplitAxis } from '#shared/reports/split-axes'

export const DEFAULT_DRIVERS_AXIS = 'project'

// why(invariant): the URL carries the split; each report reads it through its own list, so an axis it does not offer (a stale link, a practice split inside one practice) shows the default instead of an empty table.
export const REGION_REPORT_AXES: readonly string[] = ['project', 'practice', 'teammate', 'surface', ...SPLIT_AXES]

export const BU_REPORT_SPLITS: readonly SplitAxis[] = SPLIT_AXES

export function resolveDriversAxis(raw: string | null | undefined, opts: { inPractice?: boolean } = {}): string {
  if (!raw || !REGION_REPORT_AXES.includes(raw)) return DEFAULT_DRIVERS_AXIS
  if (raw === 'practice' && opts.inPractice) return DEFAULT_DRIVERS_AXIS
  return raw
}

export function resolveBuSplit(raw: string | null | undefined): SplitAxis {
  return (BU_REPORT_SPLITS as readonly string[]).includes(raw ?? '') ? (raw as SplitAxis) : SPLIT_AXES[0]
}
