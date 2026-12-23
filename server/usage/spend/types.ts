import type { SQL } from 'drizzle-orm'
import type { SourceKey } from '../../../shared/usage/provider-capabilities'
import type { UsageScope } from '../../reporting/engine/scope'
import type { OneProjectReadOptions, ProjectSpendOptions, ProjectTotalsBasis, SpendWindow } from '../complete-spend'
import type { RollupGate } from '../rollup-gate'

export type { SpendWindow }

export interface SpendClock {
  now: string
  today: string
  settledThrough: string
}

export interface SpendScope {
  projectIds?: readonly string[] | null
  teammateId?: string
  clamp?: UsageScope
  people?: SQL
  read?: OneProjectReadOptions
  basis?: ProjectTotalsBasis | null
  ownLive?: ProjectSpendOptions['ownLive']
  gate?: RollupGate | null
  // why(invariant): the provider-sourced days a person put on the project themselves (own rows, no assignment share, no telemetry session): what a source-day line of the spend breakdown counts.
  sourceDays?: boolean
}

export interface SpendQuery {
  scope: SpendScope
  window: SpendWindow
  clock?: SpendClock
  // why(perf): a route that makes several spend reads in one request hands every query the same `archivedThroughOnce(tx)`, so the floor is one statement a request, not one per read.
  archivedThrough?: PromiseLike<string | null>
}

export interface SpendGap {
  reason: string
  usd: number
}

export type SpendDimKey = 'project' | 'day' | 'model' | 'surface' | 'activity' | 'person'

export interface SpendRow {
  key: string
  label: string
  dims: Partial<Record<SpendDimKey, string | null>>
  usd: number
  tokens: number
  interactions: number
  measured: boolean
  unpricedTokens: number
  unpricedRecords: number
  gaps: SpendGap[]
  sources: SourceKey[]
  qualifiers?: string[]
  partial?: boolean
  leavesOutPrice?: boolean
  provenances?: Record<string, number>
}

export interface FloorDisclosure {
  archivedThrough: string | null
  windowReachesBelow: boolean
}

export interface SpendResult<T = SpendRow> {
  rows: T[]
  floor: FloorDisclosure
}

export interface TierExposureRow extends SpendRow {
  provider: string
  tier: string | null
  contextWindow: string | null
  tokensMeasured: boolean
  interactionsMeasured: boolean
}
