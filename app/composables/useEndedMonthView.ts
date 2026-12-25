import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { monthEnd, monthWithin, type PeriodBounds } from '../components/reporting/period-presets'
import type { ProjectChargebackResp, ProjectResp } from '../components/projects/page/team'
import type { UseReportState } from './useReportState'

// why(invariant): on an ended project the close-out is the page; the month view sits behind one control, closed by default (issue 986).
export function useEndedMonthView(payload: Ref<ProjectResp | ProjectChargebackResp | null | undefined> | ComputedRef<ProjectResp | ProjectChargebackResp | null>, rs: UseReportState) {
  // why(invariant): on an ended project the close-out is the page; the month view (current-month sessions, forecast, team change) sits behind one control, closed by default, so no figure for a period after the end shows unless the reader asks (issue 986).
  const showMonth = ref(false)
  const closeOutWindow = ref<{ from: string; to: string; lastSpendDay: string | null } | null>(null)
  const closeOutFailed = ref(false)
  const closeOutRef = ref<{ refresh: () => Promise<void> } | null>(null)
  // why(invariant): a change through Manage, or the project reopening, can move its start, end and last spend, so the bounds wait for a fresh close-out rather than reuse the last one.
  function forgetCloseOut() {
    closeOutWindow.value = null
    closeOutFailed.value = false
  }
  watch(() => payload.value?.project.ended === true, (ended) => { if (!ended) forgetCloseOut() })
  // why(invariant): the project's dates are the close-out's start and its last day (the server's, the day before the exclusive end); until the close-out has said where the project starts there are no bounds, so no month is picked or shown.
  const endedBounds = computed<PeriodBounds | null>(() => {
    const last = payload.value?.project.ended ? payload.value.project.last_day : null
    const start = closeOutWindow.value?.from
    return last && start ? { from: start, to: last } : null
  })
  const noDaysInside = computed(() => !!endedBounds.value?.from && endedBounds.value.from > endedBounds.value.to)
  const usableBounds = computed(() => (noDaysInside.value ? null : endedBounds.value))
  const insideBounds = (w: { from: string; to: string } | null | undefined, b: PeriodBounds) =>
    !!w && w.to <= b.to && (!b.from || w.from >= b.from)
  // why(invariant): the figures shown are the payload's, so the month view waits until the payload's own window lies inside the project's dates; until the bounded read lands, the current month's figures (days after the end) never show.
  const monthViewShown = computed(() => {
    const p = payload.value
    if (!p?.project.ended) return true
    const b = usableBounds.value
    return showMonth.value && !!b && insideBounds(p.window, b)
  })
  const monthViewWaitLine = computed(() =>
    closeOutFailed.value && !closeOutWindow.value
      ? "The month view needs the project's dates from the close-out above, which did not load."
      : noDaysInside.value
        ? 'The project has no days inside its dates, so there is no month to show.'
        : 'Loading the month…',
  )
  const askedWindow = computed(() =>
    rs.from.value && rs.to.value
      ? { from: rs.from.value, to: rs.to.value }
      : rs.month.value
        ? { from: `${rs.month.value}-01`, to: monthEnd(rs.month.value) }
        : null,
  )
  // why(invariant): a period asked for is kept while it lies inside the project's dates and clipped to them where it overlaps; only with none asked, or one wholly outside, does the view fall back to the last month with spend.
  function holdToBounds() {
    const b = usableBounds.value
    const asked = askedWindow.value
    if (!showMonth.value || !b || insideBounds(asked, b)) return
    const overlaps = !!asked && asked.from <= b.to && (!b.from || asked.to >= b.from)
    if (overlaps) {
      return rs.patch({ month: null, from: b.from && asked!.from < b.from ? b.from : asked!.from, to: asked!.to > b.to ? b.to : asked!.to })
    }
    const spend = closeOutWindow.value?.lastSpendDay
    rs.patch(monthWithin((spend && spend <= b.to ? spend : b.to).slice(0, 7), b))
  }
  function toggleMonthView() {
    showMonth.value = !showMonth.value
    holdToBounds()
  }
  watch([askedWindow, usableBounds], () => holdToBounds())

  return { showMonth, closeOutWindow, closeOutFailed, closeOutRef, forgetCloseOut, usableBounds, monthViewShown, monthViewWaitLine, toggleMonthView }
}
