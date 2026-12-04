// why(security): warn only, never throw; an unprobed deployed secret scoring low must not take every environment down at boot.
import { defineNitroPlugin } from 'nitropack/runtime'
import { consola } from 'consola'
import { checkEnvKeyStrength } from '../auth/key-strength'

const CHECKS: ReadonlyArray<{ name: string; minLength: number }> = [
  { name: 'NUXT_OIDC_SESSION_SECRET', minLength: 48 },
  { name: 'NUXT_OIDC_AUTH_SESSION_SECRET', minLength: 48 },
  { name: 'NUXT_OIDC_TOKEN_KEY', minLength: 44 },
]

export default defineNitroPlugin(() => {
  for (const { name, minLength } of CHECKS) {
    if (!process.env[name]) continue
    const result = checkEnvKeyStrength(name, { minLength })
    if (!result.ok) {
      consola.warn(`[secret-strength] ${result.message}`)
    }
  }
})
