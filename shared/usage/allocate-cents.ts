const CENT_EPSILON = 1e-9


export function allocateCents(parts: readonly number[], total?: number): number[] {
  const clean = parts.map((p) => (Number.isFinite(p) ? p : 0))
  const rawTotal = total !== undefined && Number.isFinite(total) ? total : clean.reduce((a, b) => a + b, 0)
  const totalCents = Math.round(rawTotal * 100)
  const exact = clean.map((p) => p * 100)
  const floored = exact.map((c) => Math.floor(c + CENT_EPSILON))
  let leftover = totalCents - floored.reduce((a, b) => a + b, 0)
  const order = exact
    .map((c, i) => ({ i, rem: c - floored[i]! }))
    .sort((a, b) => (leftover >= 0 ? b.rem - a.rem : a.rem - b.rem))
  const cents = [...floored]
  const step = leftover >= 0 ? 1 : -1
  for (let k = 0; leftover !== 0 && order.length > 0; k = (k + 1) % order.length) {
    const idx = order[k]!.i
    cents[idx] = cents[idx]! + step
    leftover -= step
  }
  return cents.map((c) => c / 100)
}

export function allocateCentsFixed(parts: readonly number[], total?: number): string[] {
  return allocateCents(parts, total).map((v) => v.toFixed(2))
}
