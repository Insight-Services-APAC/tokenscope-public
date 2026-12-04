export type LooseFetch = <T = unknown>(url: string, opts?: Record<string, unknown>) => Promise<T>

// why(invariant): Nitro's typed `$fetch` reads the whole route table for a non-literal URL and can hit TS2589, so a dynamic URL goes through this plain signature.
export const looseFetch: LooseFetch = (url, opts) => (globalThis.$fetch as unknown as LooseFetch)(url, opts)
