export const ADVISORY_INFO =
  "Usage is marked indicative when it is from Copilot, was sent again later to fill a gap, or comes from a Claude organisation TokenScope does not check against the provider's figures."

export function advisorySentence(amount: string, span: string): string {
  return `${amount} of ${span} is indicative: worked out from the devices' own reports, and it may differ from what the provider records.`
}
