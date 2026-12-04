// why(security): length alone passes a repeated 32-char key; the entropy floor (3.5 bits/byte) rejects trivially weak keys.

export interface KeyStrengthFloors {
  minLength?: number
  minEntropy?: number
}

export type KeyStrengthFailureReason = 'missing-or-short' | 'low-entropy'

export interface KeyStrengthResult {
  ok: boolean
  reason?: KeyStrengthFailureReason
  message?: string
  entropy?: number
}

const DEFAULT_MIN_LENGTH = 32
const DEFAULT_MIN_ENTROPY = 3.5

export function shannonEntropyBitsPerByte(s: string): number {
  if (s.length === 0) return 0
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const c of counts.values()) {
    const p = c / s.length
    h -= p * Math.log2(p)
  }
  return h
}

export function checkEnvKeyStrength(
  name: string,
  { minLength = DEFAULT_MIN_LENGTH, minEntropy = DEFAULT_MIN_ENTROPY }: KeyStrengthFloors = {},
): KeyStrengthResult {
  const raw = process.env[name]
  if (!raw || raw.length < minLength) {
    return {
      ok: false,
      reason: 'missing-or-short',
      message: `${name} is missing or too short (need >= ${minLength} chars). Generate via: openssl rand -base64 48`,
    }
  }
  const entropy = shannonEntropyBitsPerByte(raw)
  if (entropy < minEntropy) {
    return {
      ok: false,
      reason: 'low-entropy',
      entropy,
      message: `${name} has insufficient entropy (${entropy.toFixed(2)} bits/byte; need >= ${minEntropy}). Generate via: openssl rand -base64 48`,
    }
  }
  return { ok: true, entropy }
}

export function requireStrongEnvKey(name: string, floors: KeyStrengthFloors = {}): string {
  const result = checkEnvKeyStrength(name, floors)
  if (!result.ok) {
    throw new Error(result.message)
  }
  return process.env[name] as string
}
