const cache = new Map<string, Intl.DateTimeFormat>()
const CACHE_MAX = 200

// why(perf): building an Intl.DateTimeFormat costs far more than formatting with one; Home built two per date label during hydration (about 0.3 s of a profiled load), so each locale and options pair is built once and reused.
export function dateTimeFormat(locale: string, options: Intl.DateTimeFormatOptions = {}): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`
  let fmt = cache.get(key)
  if (fmt === undefined) {
    if (cache.size >= CACHE_MAX) cache.clear()
    // locale-ok: every caller of dateTimeFormat names its locale (the pinned-locale ratchet checks them).
    fmt = new Intl.DateTimeFormat(locale, options)
    cache.set(key, fmt)
  }
  return fmt
}
