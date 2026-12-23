import type { ChargeGap } from '../usage/charge-gap'
import type { BilledLaneMeta, ChargebackCoverage, DriverRow, PeoplePageMeta } from './types'
import type { PlacementClocks } from '../placement/precedence'

export const REPORTING_LINE_AXES = ['manager', 'job-function'] as const
export type ReportingLineAxis = (typeof REPORTING_LINE_AXES)[number]

export function isReportingLineAxis(v: unknown): v is ReportingLineAxis {
  return typeof v === 'string' && (REPORTING_LINE_AXES as readonly string[]).includes(v)
}

export const NOT_IN_DIRECTORY_KEY = '__not_in_directory'
export const NOT_IN_DIRECTORY_LABEL = 'Not in today’s directory'
export const NOT_IN_DIRECTORY_NOTE =
  'People with a TokenScope account that today’s directory does not hold: they have left, or were never in it. Their manager and job function are not known.'

export const GUEST_ACCOUNTS_KEY = '__guest_accounts'
export const GUEST_ACCOUNTS_LABEL = 'Guest accounts'
export const GUEST_ACCOUNTS_NOTE =
  'People who are in the directory as guests. Guests have no manager chain or job function here.'

export const NOT_MATCHED_KEY = '__not_matched'
export const NOT_MATCHED_LABEL = 'Not yet matched to a directory account'
export const NOT_MATCHED_NOTE =
  'People TokenScope knows only from billing or a first device enrolment, whose email is not held by exactly one non-guest directory account (none, two or more, or only a guest), or whose matching account has no reporting line yet. Their manager and job function are not known.'

export const OUTSIDE_SCOPE_KEY = '__outside_scope'
export const OUTSIDE_SCOPE_LABEL = 'Chain outside this report'
export const OUTSIDE_SCOPE_NOTE =
  'People whose whole manager chain, themselves included, lies outside what this report covers, so no manager can be named here.'

export const NO_JOB_FUNCTION_KEY = '__no_job_function'
export const NO_JOB_FUNCTION_LABEL = 'No job function'
export const NO_JOB_FUNCTION_NOTE =
  'People who are in today’s directory but have no value in the job function field.'

export const NOT_TIED_KEY = '__not_tied'
export const NOT_TIED_LABEL = 'Not tied to a person'
export const NOT_TIED_NOTE =
  'Billed charges that belong to no person, such as GitHub’s pooled bill.'

export const OWN_SPEND_KEY_PREFIX = '__own:'
export const JOB_FUNCTION_KEY_PREFIX = 'jf:'

export function ownSpendLabel(name: string): string {
  return `${name} (own spend)`
}

export const REPORTING_LINE_BASIS = 'today’s reporting lines'
export const REPORTING_LINE_BASIS_NOTE =
  'All spend, past included, is grouped by the manager chain and job function each person has in the directory today. When someone changes manager, their past spend moves with them.'

export const REPORTING_LINE_AXIS_LABELS: Readonly<Record<ReportingLineAxis, string>> = {
  manager: 'Manager',
  'job-function': 'Job function',
}

export const JOB_FUNCTION_FIELDS = [
  'job_title',
  'department',
  'division',
  'company_name',
  'office_location',
  'cost_center',
] as const
export type JobFunctionField = (typeof JOB_FUNCTION_FIELDS)[number]

export const JOB_FUNCTION_FIELD_LABELS: Readonly<Record<JobFunctionField, string>> = {
  job_title: 'Job title',
  department: 'Department',
  division: 'Division',
  company_name: 'Company name',
  office_location: 'Office location',
  cost_center: 'Directory code (costCenter)',
}

export function isJobFunctionField(v: unknown): v is JobFunctionField {
  return typeof v === 'string' && (JOB_FUNCTION_FIELDS as readonly string[]).includes(v)
}

export interface ReportingLinePerson {
  oid: string
  label: string
}

// why(invariant): usd is null when the provider priced none of the group's charge; chargeIncomplete says it is only the priced part.
export type ReportingLineRow = Omit<DriverRow, 'usd'> & { usd: number | null; chargeIncomplete?: ChargeGap }

export interface ReportingLineReport {
  axis: ReportingLineAxis
  lens: 'usage' | 'chargeback'
  rows: ReportingLineRow[]
  headlineUsd: number | null
  chargeIncomplete?: ChargeGap
  people: PeoplePageMeta
  parent: ReportingLinePerson | null
  trail: ReportingLinePerson[]
  directory: { read: boolean; builtAt: string | null; check?: PlacementClocks }
  jobFunctionFieldLabel: string
  billedLane?: BilledLaneMeta
  chargebackCoverage?: ChargebackCoverage
  measure: 'attributed' | 'billed'
}
