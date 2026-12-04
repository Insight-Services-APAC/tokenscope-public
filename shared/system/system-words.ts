
export interface SignInInput {
  tenantId: string
  clientIdSet: boolean
  signInCredentialSet: boolean
  devMode: boolean
  personaOverride?: boolean
}

export interface SignInWords {
  ok: boolean
  text: string
  nextStep: string | null
}

const CLIENT_ID_VAR = 'NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID'
const CLIENT_SECRET_VAR = 'NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET'

export function signInWords(i: SignInInput): SignInWords {
  if (i.devMode) {
    return i.personaOverride
      ? {
          ok: false,
          text: 'Sign-in is by the development persona picker, so Microsoft accounts are not used while development sign-in is on',
          nextStep: 'Switch development sign-in off to let people sign in with Microsoft accounts.',
        }
      : {
          ok: false,
          text: 'Nobody can sign in: development sign-in is on, the persona override is off, and Microsoft accounts are not used while development sign-in is on',
          nextStep: 'Switch development sign-in off, or allow the persona override.',
        }
  }
  const missing = [
    ...(i.tenantId ? [] : ['the Entra tenant (read from the token URL)']),
    ...(i.clientIdSet ? [] : [CLIENT_ID_VAR]),
    ...(i.signInCredentialSet ? [] : [CLIENT_SECRET_VAR]),
  ]
  if (missing.length === 0) {
    const demo = i.personaOverride ? ' Admins can also act as a demo persona.' : ''
    return { ok: true, text: `Microsoft Entra, 1 tenant. The sign-in app has its client id and secret set.${demo}`, nextStep: null }
  }
  const nextStep =
    'Ask whoever deploys this installation to add the Entra tenant and app registration, then redeploy. The deployment guide lists the steps.'
  return missing.length === 3
    ? { ok: false, text: 'Not set up: nobody can sign in with a Microsoft account yet', nextStep }
    : { ok: false, text: `Not fully set up: Microsoft sign-in is missing ${missing.join(' and ')}`, nextStep }
}

export interface SessionStoreInput {
  durable: boolean
  reachable: boolean
}

export interface SessionWords {
  ok: boolean
  text: string
}

export function sessionWords(s: SessionStoreInput): SessionWords {
  if (s.durable && s.reachable) return { ok: true, text: 'Kept in the database: sign-ins survive deploys and extra replicas' }
  if (!s.durable) {
    return {
      ok: false,
      text: 'Kept in memory only: every deploy signs everyone out, and people loop at the sign-in page once a second replica runs. Ask the deployer to switch on the database session store.',
    }
  }
  return { ok: false, text: 'The session store is not answering, so sign-in will fail until it is back' }
}

export function databaseWords(fact: string): string {
  if (fact === 'ok') return 'Reachable'
  if (fact === 'down') return 'Not reachable'
  if (fact === 'unknown') return 'Unknown, the check could not run'
  return 'Checking'
}

export function humaniseKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .toLowerCase()
}

export function featuresWords(features: Record<string, boolean>): string {
  const keys = Object.keys(features)
  if (keys.length === 0) return 'No optional features are switched on or off for this installation.'
  const on = keys.filter((k) => features[k]).map(humaniseKey)
  const off = keys.filter((k) => !features[k]).map(humaniseKey)
  const parts: string[] = []
  if (on.length > 0) parts.push(`On: ${on.join(', ')}.`)
  if (off.length > 0) parts.push(`Off: ${off.join(', ')}.`)
  return parts.join(' ')
}

export function regionWords(region: { displayName: string } | null): string {
  return region ? region.displayName : 'No region is assigned to this session'
}
