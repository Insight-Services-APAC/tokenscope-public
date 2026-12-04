// why(security): the committed value is the inert placeholder; the real secret is injected into the published copy only, never into git.

const PLACEHOLDER = '__TOKENSCOPE_ENROLLMENT_SECRET__'

const BUNDLED_ENROLLMENT_SECRET = PLACEHOLDER

export function resolveEnrollmentSecret(env = process.env) {
  const fromEnv = (env?.TOKENSCOPE_ENROLLMENT_SECRET ?? '').trim()
  if (fromEnv) return fromEnv
  const baked = (BUNDLED_ENROLLMENT_SECRET ?? '').trim()
  return baked && baked !== PLACEHOLDER ? baked : ''
}
