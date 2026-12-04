import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  GOV_VELOCITY_SPIKE_THRESHOLD,
  loadGovernanceSettingResolver,
  resolveGovernanceSetting,
} from '../utils/governance-settings'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const VELOCITY_SPIKE_DIAL = GOV_VELOCITY_SPIKE_THRESHOLD

export function resolveVelocitySpikeThreshold(db: Db, regionId?: string | null): Promise<number> {
  return resolveGovernanceSetting(db, GOV_VELOCITY_SPIKE_THRESHOLD, regionId)
}

export function loadVelocitySpikeResolver(db: Db): Promise<(regionId: string | null) => number> {
  return loadGovernanceSettingResolver(db, GOV_VELOCITY_SPIKE_THRESHOLD)
}

export function isVelocitySpike(
  currentUsd: number,
  baselineMeanUsd: number,
  threshold: number,
): boolean {
  if (baselineMeanUsd <= 0) return false
  return (currentUsd - baselineMeanUsd) / baselineMeanUsd >= threshold
}
