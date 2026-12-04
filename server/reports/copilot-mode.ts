export type CopilotFinanceMode = 'pool-utilisation' | 'chargeback'

export function copilotChargebackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.NUXT_COPILOT_CHARGEBACK_ENABLED ?? '').trim().toLowerCase()
  return v === 'true' || v === '1' || v === 'yes'
}

export function copilotFinanceMode(env: NodeJS.ProcessEnv = process.env): CopilotFinanceMode {
  return copilotChargebackEnabled(env) ? 'chargeback' : 'pool-utilisation'
}
