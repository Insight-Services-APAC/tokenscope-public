export function formatUsd(n: number): string {
  if (n > 0 && n < 0.005) return '< $0.01'
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
}
