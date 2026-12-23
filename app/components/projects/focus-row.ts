// why(invariant): the button that shows the rest of a list removes itself, so focus moves to the first row it added, or the keyboard would start again at the top of the page.
export function focusRow(list: HTMLElement | null, index: number): void {
  const row = list?.children[index]
  if (!(row instanceof HTMLElement)) return
  const target = row.querySelector<HTMLElement>('button, a[href]') ?? row
  if (target === row) row.tabIndex = -1
  target.focus()
}
