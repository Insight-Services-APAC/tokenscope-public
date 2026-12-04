// why(security): never commit a live secret here; the placeholder supplies no bundled secret, and enrolment may still use an explicit TOKENSCOPE_ENROLLMENT_SECRET.

const PLACEHOLDER = '__TOKENSCOPE_ENROLLMENT_SECRET__'

const BUNDLED_ENROLLMENT_SECRET = PLACEHOLDER

export function resolveEnrollmentSecret(env = process.env) {
  const fromEnv = (env?.TOKENSCOPE_ENROLLMENT_SECRET ?? '').trim()
  if (fromEnv) return fromEnv
  const baked = (BUNDLED_ENROLLMENT_SECRET ?? '').trim()
  return baked && baked !== PLACEHOLDER ? baked : ''
}
