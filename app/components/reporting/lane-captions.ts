import type { ReportLane } from '../../composables/useReportState'
import { BU_LABEL } from '#shared/reports/vocabulary'

export const PLACEMENT_NOTE =
  `Usage is grouped by where each person sits now. On ${BU_LABEL} pages, usage tagged to a project counts toward the project's ${BU_LABEL}. A reported month's own figures are finance's export.`

export const REPORT_LANE_CAPTIONS: Record<ReportLane, string> = {
  usage: 'Provider usage truth — what was consumed. Not an invoice; includes NFR/exempt.',
  chargeback:
    'Cost-of-record — what cross-charges to Business Units. Copilot bills one pooled invoice per Business Unit (pending validation), so per-person and per-model breakdowns are Anthropic’s charge alone.',
}
