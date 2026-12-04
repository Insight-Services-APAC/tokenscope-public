export function snapshotEnv(): () => void {
  const before = new Map<string, string | undefined>(
    Object.keys(process.env).map((k) => [k, process.env[k]]),
  )
  return () => {
    for (const k of Object.keys(process.env)) {
      if (!before.has(k)) Reflect.deleteProperty(process.env, k)
    }
    for (const [k, v] of before) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else if (process.env[k] !== v) process.env[k] = v
    }
  }
}
