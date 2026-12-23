import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { loadAllPersistedCoverage } from '../reconciliation/coverage-store'
import type { ReportCoverageMeta } from '../../shared/reports/types'

type Db = PostgresJsDatabase<Record<string, unknown>>

export async function reportCoverageMeta(db: Db): Promise<ReportCoverageMeta> {
  try {
    const all = await loadAllPersistedCoverage(db)
    if (all.length === 0) {
      return { applicable: false, denominator: null, connected: 0, nonConnected: 0, stale: false }
    }
    let denominatorKnown = true
    let denominator = 0
    let connected = 0
    let nonConnected = 0
    let stale = false
    for (const ent of all) {
      if (!ent.census.available || ent.census.capped || ent.census.stale) denominatorKnown = false
      if (ent.census.stale) stale = true
      if (denominatorKnown && ent.census.orgCount != null) denominator += ent.census.orgCount
      for (const o of ent.orgs) {
        if (o.state === 'connected') connected += 1
        else nonConnected += 1
      }
    }
    return { applicable: true, denominator: denominatorKnown ? denominator : null, connected, nonConnected, stale }
  } catch {
    return { applicable: false, denominator: null, connected: 0, nonConnected: 0, stale: false, readFailed: true }
  }
}
