export interface LateFeed {
  name: string
  // why(provider): some of this provider's usage also reaches TokenScope from the person's own device, so only part of its figures waits for the provider.
  part?: true
  days: number
  // why(invariant): the UTC day of its last complete pull; that day and every later one may lack usage.
  since: string
}

export function lateFeedsSentence(feeds: readonly LateFeed[] | null | undefined): string | null {
  if (!feeds?.length) return null
  const each = feeds.map((f) => `${f.part ? `Some of ${f.name}` : f.name}'s figures are ${f.days} ${f.days === 1 ? 'day' : 'days'} late.`)
  return `${each.join(' ')} There's nothing for you to do.`
}
