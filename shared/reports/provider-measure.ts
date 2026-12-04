export type BilledMeasure = 'billed' | 'consumption'

export type ArmMeasure = BilledMeasure | 'pooled-chargeback'

export function isChargeMeasure(measure: ArmMeasure): boolean {
  return measure === 'billed' || measure === 'pooled-chargeback'
}

export function spendClassForMeasure(measure: ArmMeasure): 'billed' | 'pooled-usage' {
  return isChargeMeasure(measure) ? 'billed' : 'pooled-usage'
}

// why(provider): github cost_usd is gross AI-credit consumption before the pooled allowance; the bill is copilot_pool_bill
export const CONSUMPTION_PROVIDERS = ['github'] as const

export function providerMeasure(provider: string): BilledMeasure {
  return (CONSUMPTION_PROVIDERS as readonly string[]).includes(provider)
    ? 'consumption'
    : 'billed'
}

export const CONSUMPTION_NOTES: Readonly<Record<string, string>> = {
  github:
    'Copilot consumption, not a charge — gross AI credits before the included allowance. The Copilot bill is pooled per Business Unit, so this is never added to a billed total.',
}

export function consumptionNote(provider: string): string {
  return (
    CONSUMPTION_NOTES[provider] ??
    `${provider} consumption, not a charge — metered usage whose bill is raised at a different grain. Never added to a billed total.`
  )
}
