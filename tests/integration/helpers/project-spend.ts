import type { SpendTx } from '../../../server/usage/spend'
import {
  spendByActivity,
  spendModelMix,
  spendModelSeries,
  spendModelSeriesWithTaggedDays,
  spendTaggedDays,
  toKindRows,
  toModelRows,
  toSeriesRows,
} from '../../../server/usage/spend'
import type { OneProjectReadOptions, SpendWindow } from '../../../server/usage/complete-spend'

// why(invariant): the project readers a page calls are the spend functions; these wrappers give a test the page-shaped rows (model rows, series rows, kind rows) of one project and window, so a test reads what the page shows.
const query = (id: string, window: SpendWindow, read?: OneProjectReadOptions) => ({
  scope: { projectIds: [id], ...(read ? { read } : {}) },
  window,
})

export const projectModelMix = async (tx: SpendTx, id: string, w: SpendWindow, read?: OneProjectReadOptions) =>
  toModelRows((await spendModelMix(tx, query(id, w, read))).rows)

export const projectModelSeries = async (tx: SpendTx, id: string, w: SpendWindow, read?: OneProjectReadOptions) =>
  toSeriesRows((await spendModelSeries(tx, query(id, w, read)))[0]!.rows)

export const projectModelSeriesPair = async (tx: SpendTx, id: string, a: SpendWindow, b: SpendWindow, read?: OneProjectReadOptions) =>
  (await spendModelSeries(tx, query(id, a, read), [a, b])).map((r) => toSeriesRows(r.rows))

export const projectTaggedDays = (tx: SpendTx, id: string, w: SpendWindow, read?: OneProjectReadOptions) => spendTaggedDays(tx, query(id, w, read))

export const projectSeriesPairAndTaggedDays = async (tx: SpendTx, id: string, a: SpendWindow, b: SpendWindow, read?: OneProjectReadOptions) => {
  const r = await spendModelSeriesWithTaggedDays(tx, query(id, a, read), a, b)
  return [toSeriesRows(r.series[0].rows), toSeriesRows(r.series[1].rows), r.taggedDays, toModelRows(r.mix.rows)] as const
}

export const projectSpendByActivity = async (tx: SpendTx, id: string, w: SpendWindow, read?: OneProjectReadOptions) =>
  toKindRows((await spendByActivity(tx, query(id, w, read))).rows)
