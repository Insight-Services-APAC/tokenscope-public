export interface MeHeroTileWire {
  key: 'attributed' | 'chargeable' | 'budgeted' | 'quota' | 'active_days'
  value_usd?: string | null
  floor_usd?: string
  charge_incomplete?: true
  count?: number
  delta_pct?: number | null
  delta_abs?: number | null
  delta_empty_reason?: string | null
  spark?: (number | null)[]
  budgeted_share_pct?: number | null
  no_budget_usd?: string
  untagged_usd?: string
  assigned_usd?: string
  days_so_far?: number
  quota_basis?: 'window-month' | 'not-current-month' | 'custom-range'
}

export interface MeHeroWindowWire {
  from: string
  to: string
  is_month: boolean
  month: string | null
  days_elapsed: number | null
  days_in_month: number | null
  spark_partial?: boolean
}
