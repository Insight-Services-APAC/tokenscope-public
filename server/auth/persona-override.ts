// why(security): demo and act-as run only on demo-capable envs, decided before any flag or role, so no env flag re-opens impersonation.
import type { Session } from '../utils/auth'

export interface PersonaGateEnv {
  devMode: boolean
  allowOverride: boolean
  demoCapable: boolean
}

export type PersonaGateVerdict =
  | { allowed: true; mode: 'dev' }
  | {
      allowed: true
      mode: 'override'
    }
  | { allowed: false; status: 401 | 403 | 404; reason: string }

export function evaluatePersonaGate(
  env: PersonaGateEnv,
  caller: Pick<Session, 'role' | 'teammateId'> | null,
): PersonaGateVerdict {
  if (!env.demoCapable) {
    return { allowed: false, status: 404, reason: 'env-not-demo-capable' }
  }

  if (env.devMode) {
    return { allowed: true, mode: 'dev' }
  }

  if (!env.allowOverride) {
    return { allowed: false, status: 404, reason: 'override-disabled' }
  }

  if (!caller) {
    return { allowed: false, status: 401, reason: 'unauthenticated' }
  }
  if (caller.role !== 'admin' && caller.role !== 'platform-admin') {
    return { allowed: false, status: 403, reason: 'role-not-admin' }
  }

  return { allowed: true, mode: 'override' }
}
