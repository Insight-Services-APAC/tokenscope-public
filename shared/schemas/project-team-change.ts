export interface TeamMemberChange {
  previous_usd: string
  current_usd: string
  change_pct: number | null
  // why(invariant): null, as change_pct is, when `incomplete`: some usage on either side has no price, so the amounts are floors and no change is known.
  change_usd: string | null
  incomplete?: true
}

// why(rbac): built only for a viewer who may see per-person figures on the project; for anyone else the block is absent.
export interface TeamChange {
  label: string
  days: number
  empty_reason: string | null
  mover_sentence: string | null
  mover_teammate_id: string | null
  members: Record<string, TeamMemberChange>
  can_ask?: boolean
}
