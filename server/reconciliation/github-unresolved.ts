import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { resolveEnterpriseCredential } from './credentials'
import type { CredentialKind } from './credentials'
import { resolveGithubRoster, resolveGithubSelfOnlyLogins } from './adapters/github'
import { GithubCopilotClient } from './adapters/github-client'
import { GithubAppAuth } from './adapters/github-app-auth'
import type { GithubEnterpriseRow } from './github-health'
import { githubProbeDay } from './github-health'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface UnresolvedCopilotLogin {
  login: string
  licenseOrg: string | null
  credits: number | null
  lastSeenDay: string | null
  // why(security): Profile text is user-editable: a display hint only, never an identity source or a basis for a bind.
  profileName: string | null
  profileEmail: string | null
  selfClaimedBy: string | null
}

export interface UnresolvedCopilotResult {
  enterpriseId: string
  externalId: string
  credentialKind: CredentialKind
  probeDay: string | null
  logins: UnresolvedCopilotLogin[]
}

export interface UnresolvedProbeClient {
  listSeats?: () => Promise<
    Array<{ assignee: { login: string }; organization?: { login: string } | null }>
  >
  getUserDailyCredits?: (day: string) => Promise<Array<{ login: string; credits: number }>>
  getUserProfile?: (login: string) => Promise<{ name: string | null; email: string | null } | null>
}

export type UnresolvedClientFactory = (args: {
  externalId: string
  kind: CredentialKind
  value: string
  appId?: string
}) => UnresolvedProbeClient

const realUnresolvedClient: UnresolvedClientFactory = ({ externalId, kind, value, appId }) => {
  if (kind === 'github-app') {
    return GithubCopilotClient.withApp(externalId, new GithubAppAuth(appId!, value)) as UnresolvedProbeClient
  }
  return GithubCopilotClient.withPat(externalId, value) as UnresolvedProbeClient
}

export class UnresolvedProbeError extends Error {
  constructor(
    readonly reason: 'no-credential' | 'roster-unavailable' | 'probe-error',
    message: string,
  ) {
    super(message)
    this.name = 'UnresolvedProbeError'
  }
}

const PROFILE_HINT_LIMIT = 25
const PROFILE_HINT_CONCURRENCY = 5
const PROFILE_HINT_DEADLINE_MS = 4_000

export interface ListUnresolvedOpts {
  now?: Date
  resolveCredential?: typeof resolveEnterpriseCredential
  buildClient?: UnresolvedClientFactory
  resolveRoster?: (db: Db, enterpriseRef: string) => Promise<Map<string, string>>
}

export async function listUnresolvedCopilotLogins(
  db: Db,
  ent: GithubEnterpriseRow,
  opts: ListUnresolvedOpts = {},
): Promise<UnresolvedCopilotResult> {
  const now = opts.now ?? new Date()
  const resolveCredential = opts.resolveCredential ?? resolveEnterpriseCredential
  const buildClient = opts.buildClient ?? realUnresolvedClient
  const rosterReader = opts.resolveRoster ?? resolveGithubRoster

  const appMode = !!ent.githubAppId?.trim()
  const credentialKind: CredentialKind = appMode ? 'github-app' : 'github-pat'

  let client: UnresolvedProbeClient
  let credential
  try {
    credential = await resolveCredential(db, { provider: 'github', externalId: ent.externalId })
  } catch (err) {
    throw new UnresolvedProbeError('no-credential', `credential resolve failed: ${String(err)}`)
  }
  if (!credential) throw new UnresolvedProbeError('no-credential', 'no credential wired')
  try {
    client = buildClient({ externalId: ent.externalId, kind: credentialKind, value: credential.value, appId: credential.appId })
  } catch {
    // why(security): Never echo the decode error: it can carry key material.
    throw new UnresolvedProbeError('probe-error', 'client build failed')
  }

  let roster: Map<string, string>
  let selfOnly: Map<string, string>
  try {
    roster = await rosterReader(db, ent.externalId)
    selfOnly = await resolveGithubSelfOnlyLogins(db, ent.externalId)
  } catch {
    throw new UnresolvedProbeError('roster-unavailable', 'identity roster read failed')
  }
  const isResolved = (key: string) => roster.has(key) && !selfOnly.has(key)

  const byLogin = new Map<string, UnresolvedCopilotLogin>()
  const probeDay = appMode ? githubProbeDay(now) : null

  try {
    if (appMode) {
      const rows = await client.getUserDailyCredits!(probeDay!)
      for (const { login, credits } of rows) {
        if (!login) continue
        const key = login.toLowerCase()
        if (isResolved(key) || byLogin.has(key)) continue
        byLogin.set(key, { login, licenseOrg: null, credits: Number.isFinite(credits) ? credits : 0, lastSeenDay: probeDay, profileName: null, profileEmail: null, selfClaimedBy: selfOnly.get(key) ?? null })
      }
    } else {
      const seats = await client.listSeats!()
      for (const seat of seats) {
        const login = seat.assignee?.login
        if (!login) continue
        const key = login.toLowerCase()
        if (isResolved(key) || byLogin.has(key)) continue
        byLogin.set(key, { login, licenseOrg: seat.organization?.login ?? null, credits: null, lastSeenDay: null, profileName: null, profileEmail: null, selfClaimedBy: selfOnly.get(key) ?? null })
      }
    }
  } catch (err) {
    throw new UnresolvedProbeError('probe-error', `roster fetch failed: ${String(err)}`)
  }

  const logins = [...byLogin.values()].sort((a, b) => a.login.localeCompare(b.login))

  if (client.getUserProfile && logins.length > 0) {
    const fetchProfile = client.getUserProfile.bind(client)
    const queue = logins.slice(0, PROFILE_HINT_LIMIT)
    let next = 0
    let deadlineExpired = false
    const worker = async () => {
      for (;;) {
        // why(perf): Checked per iteration: workers must stop calling the provider once the response has gone out.
        if (deadlineExpired) return
        const i = next++
        const row = queue[i]
        if (!row) return
        try {
          const profile = await fetchProfile(row.login)
          if (!profile) continue
          row.profileName = profile.name
          row.profileEmail = profile.email
        } catch {
          // A decoration failure is not a probe failure. Nothing is logged per row: on a wholly
          // unreachable profile API this would be one warn per unresolved login, which buries
          // the real signal without telling an operator anything the null hint doesn't show.
        }
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => { deadlineExpired = true; resolve() }, PROFILE_HINT_DEADLINE_MS)
      timer.unref?.()
    })
    try {
      await Promise.race([
        Promise.all(Array.from({ length: Math.min(PROFILE_HINT_CONCURRENCY, queue.length) }, worker)),
        deadline,
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (deadlineExpired) {
      consola.warn('[github-unresolved] profile hint pass hit its deadline; some rows render without hints', {
        enterprise: ent.externalId,
      })
    }
  }

  return { enterpriseId: ent.enterpriseId, externalId: ent.externalId, credentialKind, probeDay, logins }
}
