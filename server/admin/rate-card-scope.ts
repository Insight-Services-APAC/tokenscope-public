// why(invariant): the costing worker and the preview share one scope rule, so a draft is previewed only where a card can price usage.
export function rateCardScopeKey(tool: string): string | null {
  return tool === 'claude-code' ? 'anthropic:claude-code' : tool === 'copilot-cli' ? 'github:copilot-cli' : null
}

// why(provider): Copilot usage is priced from AI credits and never from a rate card, so only Claude Code usage is priced by a card.
export function scopeIsRateCardPriced(scopeKey: string): boolean {
  return scopeKey === rateCardScopeKey('claude-code')
}
