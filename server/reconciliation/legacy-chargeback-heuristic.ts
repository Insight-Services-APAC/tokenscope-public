export const CHARGEBACK_EXEMPT_HEURISTIC = /(?:^|[-_ ])(?:demo|nfr)(?:[-_ )]|$)/i

export function chargebackExemptOrgSet(): Set<string> {
  const out = new Set<string>()
  for (const raw of [process.env.NUXT_GITHUB_CHARGEBACK_EXEMPT_ORGS, process.env.NUXT_GITHUB_NFR_DEMO_ORGS]) {
    if (!raw) continue
    for (const s of raw.split(',')) {
      const v = s.trim().toLowerCase()
      if (v) out.add(v)
    }
  }
  return out
}

export function isChargebackExemptOrg(licenseOrg: string | null, configured: Set<string>): boolean {
  if (!licenseOrg) return false
  return configured.has(licenseOrg.toLowerCase()) || CHARGEBACK_EXEMPT_HEURISTIC.test(licenseOrg)
}

export const nfrDemoOrgSet = chargebackExemptOrgSet

export const isNfrDemoOrg = isChargebackExemptOrg

export function chargebackExemptEnterpriseSet(): Set<string> {
  const out = new Set<string>()
  const raw = process.env.NUXT_GITHUB_CHARGEBACK_EXEMPT_ENTERPRISES
  if (raw) {
    for (const s of raw.split(',')) {
      const v = s.trim().toLowerCase()
      if (v) out.add(v)
    }
  }
  return out
}

export function isChargebackExemptEnterprise(enterpriseRef: string, configured: Set<string>): boolean {
  return configured.has(enterpriseRef.toLowerCase()) || CHARGEBACK_EXEMPT_HEURISTIC.test(enterpriseRef)
}
