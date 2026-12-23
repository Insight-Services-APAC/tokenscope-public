import type { UsageSurfaceWeeklyCell } from '#shared/reports/types'
import { buildWeeklyLanes, type BuiltWeeklyLanes } from './charts/weekly-lanes'

export const HERO_REMAINDER_LABEL = 'Other surfaces (composition varies)'

export interface BuiltSurfaceHeroDonut {
  slices: Array<{ lane: string; label: string; value: number }>
  totalUsd: number
  laneIds: string[]
}

export interface BuiltSurfaceHero extends BuiltWeeklyLanes {
  donut: BuiltSurfaceHeroDonut
}

export function buildSurfaceHero(
  cells: readonly UsageSurfaceWeeklyCell[],
  opts: { from: string; to: string; today: string },
): BuiltSurfaceHero {
  const built = buildWeeklyLanes(cells, { ...opts, remainderLabel: HERO_REMAINDER_LABEL })

  const slices = built.series
    .map((s) => ({
      lane: s.key,
      label: s.name,
      value: s.data.reduce((a, p) => a + (p.y ?? 0), 0),
    }))
    .filter((s) => s.value !== 0)
  return {
    ...built,
    donut: {
      slices,
      totalUsd: slices.reduce((a, s) => a + s.value, 0),
      laneIds: slices.map((s) => s.lane),
    },
  }
}

export function heroHasData(built: BuiltSurfaceHero | null): boolean {
  return Boolean(built && built.series.some((s) => s.data.some((p) => p.y !== 0)))
}
