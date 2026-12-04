export function focusIfLost(selector: string): void {
  if (typeof document === 'undefined') return
  const active = document.activeElement as HTMLElement | null
  const lost =
    !active ||
    active === document.body ||
    !active.isConnected ||
    (active as HTMLButtonElement).disabled === true
  if (lost) document.querySelector<HTMLElement>(selector)?.focus()
}
