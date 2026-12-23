
export const SPEND_LENSES = ['usage', 'chargeback'] as const

export type SpendLens = (typeof SPEND_LENSES)[number]

export function parseSpendLens(raw: unknown, fallback: SpendLens = 'usage'): SpendLens {
  const v = Array.isArray(raw) ? raw[0] : raw
  return typeof v === 'string' && (SPEND_LENSES as readonly string[]).includes(v)
    ? (v as SpendLens)
    : fallback
}

export interface SpendLensCopy {
  label: string
  qualifier: string
  basis: string
  caption: string
}

export const PERSONAL_LENS_COPY: Readonly<Record<SpendLens, SpendLensCopy>> = {
  usage: {
    label: 'Usage',
    qualifier: 'attributed',
    basis: 'attributed usage · connected and provider-reported surfaces, at our rate card · month to date',
    caption: 'Every token you spent this month on the tools and providers TokenScope can see, valued at our rate card.',
  },
  chargeback: {
    label: 'Chargeback',
    qualifier: 'billed',
    basis: 'chargeback · what cross-charges to your Business Unit · month to date',
    caption:
      'What your usage cross-charges to your Business Unit. Claude is billed per person. OpenAI is included only when your organisation charges its bill. Copilot is billed pooled per Business Unit and has no per-person charge.',
  },
} as const

// why(invariant): a window other than one month (This quarter, Year to date, a custom range) must not say "month to date" or "this month".
const PERSONAL_RANGE_COPY: Readonly<Record<SpendLens, Pick<SpendLensCopy, 'basis' | 'caption'>>> = {
  usage: {
    basis: 'attributed usage · connected and provider-reported surfaces, at our rate card · the selected range',
    caption: 'Every token you spent in the selected range on the tools and providers TokenScope can see, valued at our rate card.',
  },
  chargeback: {
    basis: 'chargeback · what cross-charges to your Business Unit · the selected range',
    caption: PERSONAL_LENS_COPY.chargeback.caption,
  },
}

export function personalLensCopy(lens: SpendLens, isMonth: boolean): SpendLensCopy {
  return isMonth ? PERSONAL_LENS_COPY[lens] : { ...PERSONAL_LENS_COPY[lens], ...PERSONAL_RANGE_COPY[lens] }
}

export const PROJECT_LENS_COPY: Readonly<Record<SpendLens, SpendLensCopy>> = {
  usage: {
    label: PERSONAL_LENS_COPY.usage.label,
    qualifier: PERSONAL_LENS_COPY.usage.qualifier,
    basis: 'attributed usage · this project',
    caption: "What this project used: its members' attributed usage, valued at our rate card.",
  },
  chargeback: {
    label: PERSONAL_LENS_COPY.chargeback.label,
    qualifier: PERSONAL_LENS_COPY.chargeback.qualifier,
    basis: 'bill chargeback · this project',
    caption: 'Bill dollars split by what was tagged; untagged spend is on no project.',
  },
} as const
