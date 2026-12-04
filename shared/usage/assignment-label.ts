export function assignmentWho(units: readonly string[], namedCount: number): string {
  const parts: string[] = []
  if (units.length > 0) parts.push(`Everyone in ${units.join(', ')}`)
  if (namedCount > 0) parts.push(`${namedCount} named ${namedCount === 1 ? 'person' : 'people'}`)
  return parts.length > 0 ? parts.join(' and ') : 'An assignment'
}

export function peopleCount(n: number): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'}`
}
