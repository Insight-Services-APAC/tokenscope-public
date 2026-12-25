import { sql, type SQL } from 'drizzle-orm'

// why(invariant): lock classids are LOCK_NAMESPACE values, acquired in ascending order or two concerns can deadlock; see docs/design/target-state-data-architecture.md (Advisory locks).
export const LOCK_NAMESPACE = {
  instance: 1,
  principal: 2,
  globalCap: 3,
  reportingSnapshot: 4,
  governanceCutover: 5,
  copilotOverageAllocation: 6,
  personalSubscription: 7,
  directoryRule: 8,
  providerTransform: 9,
  allocationTopup: 10,
  // why(invariant): one Copilot enterprise-day's rows are replaced in one transaction, taken after the reconciliation_record table lock and alone (docs/design/copilot-day-correction.md).
  copilotDay: 11,
  openAiDay: 12,
  rateCard: 13,
  feedbackDay: 14,
} as const

export type LockNamespace = keyof typeof LOCK_NAMESPACE

export function advisoryXactLock(ns: LockNamespace, key: string): SQL {
  return sql`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE[ns]}::int, hashtext(${key})::int)`
}

export function advisoryXactTryLock(ns: LockNamespace, key: string): SQL {
  return sql`SELECT pg_try_advisory_xact_lock(${LOCK_NAMESPACE[ns]}::int, hashtext(${key})::int) AS locked`
}

export const GLOBAL_CAP_KEY = {
  confirmed: 0,
  provisional: 1,
} as const

export type GlobalCapDomain = keyof typeof GLOBAL_CAP_KEY

export function advisoryGlobalCapLock(domain: GlobalCapDomain): SQL {
  return sql`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE.globalCap}::int, ${GLOBAL_CAP_KEY[domain]}::int)`
}

export function sessionTagXactLock(conversationId: string, teammateId: string): SQL {
  return sql`SELECT pg_advisory_xact_lock(hashtext(${conversationId} || '|' || ${teammateId}::text))`
}
