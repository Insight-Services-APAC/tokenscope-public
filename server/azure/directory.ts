// why(security): the provision endpoint re-resolves the picked oid via getDirectoryUserByOid; a client-supplied email or name is spoofable.
import {
  resilientFetch,
  DeadlinePassedError,
  abortReason,
  markCutByDeadline,
  responseUnderDeadline,
  wasCutByDeadline,
} from '../utils/resilient-fetch'

const GRAPH_SCOPE = 'https://graph.microsoft.com/.default'

export const GRAPH_TIMEOUT_MS = 10_000

export const WORKER_GRAPH_RETRIES = 2

export interface GraphCallOptions {
  retries?: number
  deadline?: number
  signal?: AbortSignal
}

export class GraphHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message = `Graph request failed (${status}) for ${path}.`,
  ) {
    super(message)
    this.name = 'GraphHttpError'
  }
}

export function isTransientGraphFailure(err: unknown): boolean {
  if (err instanceof GraphHttpError) return err.status === 429 || err.status >= 500
  if (err instanceof DeadlinePassedError) return true
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined
  if (name === 'TimeoutError' || name === 'AbortError') return true
  return err instanceof TypeError && err.message === 'fetch failed'
}

// why(provider): a 404 from the token endpoint is a misconfigured mint, not absence; reading it as absence would place every identity on the global bucket.
const isGraphNotFound = (err: unknown): boolean =>
  err instanceof GraphHttpError && err.status === 404 && err.path !== 'token'

function transport(call: GraphCallOptions, timeoutMs = GRAPH_TIMEOUT_MS) {
  return { timeoutMs, retries: call.retries ?? 0, deadline: call.deadline, signal: call.signal }
}

const MINT_TRANSPORT = { timeoutMs: GRAPH_TIMEOUT_MS, retries: 1 }

export function graphBaseUrl(): string {
  return process.env.NUXT_GRAPH_BASE_URL?.replace(/\/$/, '') ?? 'https://graph.microsoft.com/v1.0'
}

function isRealGraph(): boolean {
  return process.env.NUXT_GRAPH_DIRECTORY_MODE === 'graph'
}

export interface DirectoryUser {
  oid: string
  email: string
  displayName: string
  // why(provider): Entra keeps UPNs unique among UPNs and proxy addresses among proxy addresses, not across; compare true mail to true mail, never the collapsed email.
  mail: string | null
  upn: string | null
  department: string | null
  jobTitle: string | null
  companyName: string | null
  country: string | null
  officeLocation: string | null
  state: string | null
  costCenter: string | null
  division: string | null
}

const REFRESH_SKEW_MS = 5 * 60 * 1000
type MintedToken = { token: string; expiresAtMs: number }
interface InFlightMint {
  promise: Promise<MintedToken>
  controller: AbortController
  waiters: number
}
let cached: MintedToken | null = null
let inFlight: InFlightMint | null = null

export function _resetGraphTokenCache(): void {
  cached = null
  inFlight = null
}

function jwtExpMs(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: number }
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null
  } catch {
    return null
  }
}

async function mintGraphToken(signal: AbortSignal): Promise<MintedToken> {
  const clientId = process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID
  const clientSecret = process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET
  const tokenUrl = process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL
  if (!clientId || !clientSecret || !tokenUrl) {
    throw new Error(
      'Graph directory in real mode needs NUXT_OIDC_PROVIDERS_ENTRA_{CLIENT_ID,CLIENT_SECRET,TOKEN_URL}.',
    )
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    scope: GRAPH_SCOPE,
    grant_type: 'client_credentials',
  })
  const res = await resilientFetch(
    tokenUrl,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    },
    { ...MINT_TRANSPORT, signal },
  )
  if (!res.ok) {
    // why(security): never surface the token response body, it may echo client_id; status only.
    throw new GraphHttpError(res.status, 'token', `Graph client-credentials token mint failed (${res.status}).`)
  }
  const json = (await res.json()) as { access_token?: string; expires_in?: number }
  if (!json.access_token) throw new Error('Graph token response had no access_token.')
  const expFromJwt = jwtExpMs(json.access_token)
  const expiresAtMs =
    expFromJwt ?? Date.now() + (json.expires_in ?? 3600) * 1000
  return { token: json.access_token, expiresAtMs }
}

async function getGraphToken(signal?: AbortSignal): Promise<string> {
  const now = Date.now()
  if (cached && cached.expiresAtMs - REFRESH_SKEW_MS > now) return cached.token
  if (signal?.aborted) throw abortReason(signal)
  if (!inFlight) {
    const controller = new AbortController()
    const mint: InFlightMint = {
      controller,
      waiters: 0,
      promise: mintGraphToken(controller.signal).finally(() => {
        if (inFlight === mint) inFlight = null
      }),
    }
    mint.promise.catch(() => undefined)
    inFlight = mint
  }
  cached = await awaitMint(inFlight, signal)
  return cached.token
}

function awaitMint(mint: InFlightMint, signal?: AbortSignal): Promise<MintedToken> {
  mint.waiters++
  return new Promise<MintedToken>((resolve, reject) => {
    let left = false
    const onAbort = () => {
      left = true
      if (--mint.waiters === 0) {
        mint.controller.abort(signal!.reason)
        if (inFlight === mint) inFlight = null
      }
      reject(abortReason(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const settle = () => {
      signal?.removeEventListener('abort', onAbort)
      if (!left) mint.waiters--
    }
    mint.promise.then(
      (v) => {
        settle()
        resolve(v)
      },
      (err: unknown) => {
        settle()
        reject(err)
      },
    )
  })
}

async function graphGet<T>(
  path: string,
  search: URLSearchParams,
  advanced = false,
  call: GraphCallOptions = {},
): Promise<T> {
  const token = await getGraphToken(call.signal)
  const url = `${graphBaseUrl()}${path}?${search.toString()}`
  const headers: Record<string, string> = { authorization: `Bearer ${token}` }
  // why(provider): $search and $count on /users are advanced queries and need ConsistencyLevel: eventual.
  if (advanced) headers['ConsistencyLevel'] = 'eventual'
  const res = await resilientFetch(url, { headers }, transport(call))
  if (!res.ok) throw new GraphHttpError(res.status, path)
  return (await res.json()) as T
}

export function graphBetaBaseUrl(): string {
  const explicit = process.env.NUXT_GRAPH_BETA_BASE_URL?.replace(/\/$/, '')
  if (explicit) return explicit
  return graphBaseUrl().replace(/\/v1\.0$/, '/beta')
}

export async function graphGetRaw(url: string, call: GraphCallOptions = {}): Promise<Response> {
  const token = await getGraphToken(call.signal)
  return resilientFetch(url, { headers: { authorization: `Bearer ${token}` } }, transport(call))
}

interface GraphUser {
  id: string
  displayName: string | null
  mail: string | null
  userPrincipalName: string | null
  department: string | null
  jobTitle: string | null
  companyName: string | null
  country: string | null
  officeLocation: string | null
  state: string | null
  employeeOrgData?: { costCenter: string | null; division: string | null } | null
}

const SELECT_BASE =
  'id,displayName,mail,userPrincipalName,department,jobTitle,companyName,country,officeLocation,state'
const SELECT_EXT = `${SELECT_BASE},employeeOrgData`
let orgDataUnavailable = false

export function _resetOrgDataLatch(): void {
  orgDataUnavailable = false
}

// why(provider): the employeeOrgData latch is set only when the base-select retry succeeds; a 400 the base select also gets is the request's own fault.
async function withSelectDegradation<T>(run: (select: string) => Promise<T>): Promise<T> {
  if (orgDataUnavailable) return await run(SELECT_BASE)
  try {
    return await run(SELECT_EXT)
  } catch (err) {
    if (!(err instanceof GraphHttpError) || err.status !== 400) throw err
    const out = await run(SELECT_BASE)
    orgDataUnavailable = true
    return out
  }
}

function toDirectoryUser(u: GraphUser): DirectoryUser {
  return {
    oid: u.id,
    email: (u.mail ?? u.userPrincipalName ?? '').trim().toLowerCase(),
    mail: u.mail?.trim().toLowerCase() || null,
    upn: u.userPrincipalName?.trim().toLowerCase() || null,
    displayName: u.displayName ?? u.mail ?? u.userPrincipalName ?? u.id,
    department: u.department ?? null,
    jobTitle: u.jobTitle ?? null,
    companyName: u.companyName ?? null,
    country: u.country ?? null,
    officeLocation: u.officeLocation ?? null,
    state: u.state ?? null,
    costCenter: u.employeeOrgData?.costCenter ?? null,
    division: u.employeeOrgData?.division ?? null,
  }
}

type MockDirectoryUser = DirectoryUser & { userPrincipalName: string }
const MOCK_DIRECTORY: MockDirectoryUser[] = [
  { oid: 'dir-oid-0001', email: 'sasha.kumar@example.com', mail: 'sasha.kumar@example.com', upn: 'sasha.kumar@example.com', userPrincipalName: 'sasha.kumar@example.com', displayName: 'Sasha Kumar', department: 'APAC Digital', jobTitle: 'Senior Engineer', companyName: 'Insight Australia', country: 'Australia', officeLocation: 'AU-Sydney', state: null, costCenter: 'CC-4310 Digital APAC', division: 'Services' },
  { oid: 'dir-oid-0002', email: 'tom.becker@example.com', mail: 'tom.becker@example.com', upn: 'tom.becker@example.com', userPrincipalName: 'tom.becker@example.com', displayName: 'Tom Becker', department: 'EMEA Data & AI', jobTitle: 'Engineer', companyName: 'Insight United Kingdom', country: 'United Kingdom', officeLocation: 'UK-London', state: null, costCenter: 'CC-2210 Data EMEA', division: 'Services' },
  { oid: 'dir-oid-0003', email: 'mei.lin@example.com', mail: 'mei.lin@example.com', upn: 'mei.lin@example.com', userPrincipalName: 'mei.lin@example.com', displayName: 'Mei Lin', department: 'APAC Digital', jobTitle: 'Practice Lead', companyName: 'Insight Australia', country: 'Australia', officeLocation: 'AU-Sydney', state: null, costCenter: 'CC-4310 Digital APAC', division: 'Services' },
  { oid: 'dir-oid-0004', email: 'carlos.ferreira@example.com', mail: 'carlos.ferreira@example.com', upn: 'carlos.ferreira@example.com', userPrincipalName: 'carlos.ferreira@example.com', displayName: 'Carlos Ferreira', department: 'US Cloud', jobTitle: 'Architect', companyName: 'Insight USA', country: 'United States', officeLocation: 'US-Chicago', state: null, costCenter: null, division: null },
  { oid: 'dir-oid-0005', email: 'nadia.haddad@example.com', mail: 'nadia.haddad@example.com', upn: 'nadia.haddad@example.com', userPrincipalName: 'nadia.haddad@example.com', displayName: 'Nadia Haddad', department: 'EMEA Data & AI', jobTitle: 'Engineering Manager', companyName: 'Insight United Kingdom', country: 'United Kingdom', officeLocation: 'UK-London', state: null, costCenter: 'CC-2210 Data EMEA', division: 'Services' },
  { oid: 'dir-oid-0006', email: 'james.oconnor@example.com', mail: 'james.oconnor@example.com', upn: 'james.oconnor@example.com', userPrincipalName: 'james.oconnor@example.com', displayName: "James O'Connor", department: 'APAC Digital', jobTitle: 'Engineer', companyName: 'Insight Australia', country: 'Australia', officeLocation: 'AU-Sydney', state: null, costCenter: 'CC-4310 Digital APAC', division: 'Services' },
  { oid: 'dir-oid-0007', email: 'rio.tanaka@example.com', mail: 'rio.tanaka@example.com', upn: 'rio.tanaka@example.com', userPrincipalName: 'rio.tanaka@example.com', displayName: 'Rio Tanaka', department: 'APAC Cyber Security', jobTitle: 'Security Lead', companyName: 'Insight Australia', country: 'Australia', officeLocation: 'AU-Sydney', state: null, costCenter: 'CC-4520 Cyber APAC', division: 'Services' },
  { oid: 'dir-oid-0007-cld', email: 'rtanaka-cld@contoso.onmicrosoft.com', mail: null, upn: 'rtanaka-cld@contoso.onmicrosoft.com', userPrincipalName: 'rtanaka-cld@contoso.onmicrosoft.com', displayName: 'Rio Tanaka (CLD)', department: 'APAC Cyber Security', jobTitle: 'Security Lead', companyName: 'Insight Australia', country: 'Australia', officeLocation: 'AU-Sydney', state: null, costCenter: 'CC-4520 Cyber APAC', division: 'Services' },
  { oid: 'dir-oid-0008', email: 'kai.wong@contoso.onmicrosoft.com', mail: null, upn: 'kwong@contoso.onmicrosoft.com', userPrincipalName: 'kwong@contoso.onmicrosoft.com', displayName: 'Kai Wong', department: 'APAC Digital', jobTitle: 'Consultant', companyName: 'Insight Australia', country: 'Australia', officeLocation: 'AU-Sydney', state: null, costCenter: null, division: null },
  { oid: 'dir-oid-9001', email: 'partner@vendor.example', mail: 'partner@vendor.example', upn: 'partner_vendor.example#ext#@contoso.onmicrosoft.com', userPrincipalName: 'partner_vendor.example#EXT#@contoso.onmicrosoft.com', displayName: 'Partner Guest', department: null, jobTitle: null, companyName: null, country: null, officeLocation: null, state: null, costCenter: null, division: null },
]

const isGuestUpn = (upn: string | null | undefined): boolean => (upn ?? '').toUpperCase().includes('#EXT#')

function mockSearch(query: string, limit: number): DirectoryUser[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  return MOCK_DIRECTORY.filter(
    (u) => !isGuestUpn(u.userPrincipalName) && (u.displayName.toLowerCase().includes(q) || u.email.includes(q)),
  ).slice(0, limit)
}

export async function searchDirectory(query: string, limit = 15): Promise<DirectoryUser[]> {
  const q = query.trim()
  if (!q) return []
  if (!isRealGraph()) return mockSearch(q, limit)

  // why(security): strip quotes and backslashes from the $search term so it cannot break out of the search expression.
  const safe = q.replace(/["\\]/g, '')
  const mkParams = (select: string) =>
    new URLSearchParams({
      $search: `"displayName:${safe}" OR "mail:${safe}"`,
      $select: select,
      $top: String(Math.min(Math.max(limit, 1), 50)),
    })
  // why(security): exclude B2B guest (#EXT#) accounts; guests must never be pickable as teammates.
  const employeesOnly = (rows: GraphUser[]) =>
    rows.filter((u) => !(u.userPrincipalName ?? '').toUpperCase().includes('#EXT#'))
  const json = await withSelectDegradation((select) =>
    graphGet<{ value: GraphUser[] }>('/users', mkParams(select), true),
  )
  return employeesOnly(json.value ?? []).map(toDirectoryUser)
}

// why(security): require exactly one non-guest match; a fuzzy match could bind a bill to an alias or a guest.
export async function sampleDirectoryUsers(limit = 200): Promise<DirectoryUser[]> {
  const top = Math.min(Math.max(limit, 1), 999)
  const notGuest = (u: GraphUser | MockDirectoryUser) =>
    !((u as { userPrincipalName?: string | null }).userPrincipalName ?? '').toUpperCase().includes('#EXT#')
  if (!isRealGraph()) return MOCK_DIRECTORY.filter(notGuest).slice(0, top)
  const json = await withSelectDegradation((select) =>
    graphGet<{ value: GraphUser[] }>('/users', new URLSearchParams({ $select: select, $top: String(top) })),
  )
  return (json.value ?? []).filter(notGuest).map(toDirectoryUser)
}

export const ROSTER_PAGE_TIMEOUT_MS = 30_000

export const ROSTER_MAX_PAGES = 5_000

const ROSTER_MANAGER_SELECT = 'id,mail,userPrincipalName,displayName'

export interface DirectoryRosterEntry {
  user: DirectoryUser
  guest: boolean
  manager: { oid: string; email: string | null; name: string | null } | null
  skuIds: string[] | null
}

export interface DirectoryRosterRead {
  entries: DirectoryRosterEntry[]
  pages: number
  nextLink?: string
}

export const ROSTER_PAGE_SIZE_MAX = 999
export const ROSTER_PAGE_SIZE_MIN = 100

export interface DirectoryRosterReadOptions {
  resumeFrom?: string
  pageSize?: number
  progress?: { pages: number; users: number }
}

export function isDirectoryTimeUp(err: unknown): boolean {
  if (err instanceof DeadlinePassedError) return true
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'TimeoutError'
}

type GraphRosterUser = GraphUser & {
  manager?: { id?: string | null; mail?: string | null; userPrincipalName?: string | null; displayName?: string | null } | null
  assignedLicenses?: Array<{ skuId?: string | null }> | null
}

function toRosterEntry(u: GraphRosterUser): DirectoryRosterEntry {
  const m = u.manager
  return {
    user: toDirectoryUser(u),
    guest: isGuestUpn(u.userPrincipalName),
    manager: m?.id
      ? { oid: m.id, email: (m.mail ?? m.userPrincipalName ?? '').toLowerCase() || null, name: m.displayName || null }
      : null,
    skuIds: Array.isArray(u.assignedLicenses)
      ? [...new Set(u.assignedLicenses.map((l) => (l?.skuId ?? '').toLowerCase()).filter((s) => /^[0-9a-f-]{36}$/.test(s)))]
      : null,
  }
}

async function graphErrorCode(res: Response): Promise<string | null> {
  const LIMIT = 16_384
  if (Number(res.headers.get('content-length') ?? '0') > LIMIT) {
    await res.body?.cancel().catch(() => {})
    return null
  }
  const reader = res.body?.getReader()
  if (!reader) return null
  // why(security): count bytes as they arrive and stop at the limit; a chunked body must not be read whole.
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > LIMIT) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: { code?: unknown } }
    const code = body?.error?.code
    return typeof code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : null
  } catch {
    return null
  }
}

export async function listDirectoryRoster(
  call: GraphCallOptions = {},
  opts: DirectoryRosterReadOptions = {},
): Promise<DirectoryRosterRead> {
  if (!isRealGraph()) {
    return {
      pages: 1,
      entries: MOCK_DIRECTORY.map((u) => {
        const edge = MOCK_MANAGER_EDGES[u.oid]
        const { userPrincipalName, ...user } = u
        return { user, guest: isGuestUpn(userPrincipalName), manager: edge ? { ...edge, name: null } : null, skuIds: [] }
      }),
    }
  }
  const base = graphBaseUrl()
  const getPage = async (url: string): Promise<{ value?: GraphRosterUser[]; '@odata.nextLink'?: string }> => {
    const token = await getGraphToken(call.signal)
    const res = await resilientFetch(
      url,
      { headers: { authorization: `Bearer ${token}` } },
      transport(call, ROSTER_PAGE_TIMEOUT_MS),
    )
    if (!res.ok) {
      const code = await graphErrorCode(res)
      throw new GraphHttpError(res.status, '/users', `Graph request failed (${res.status}) for /users${code ? `: ${code}` : ''}.`)
    }
    try {
      return (await res.json()) as { value?: GraphRosterUser[]; '@odata.nextLink'?: string }
    } catch (err) {
      if (isDirectoryTimeUp(err) && !call.signal?.aborted && responseUnderDeadline(res)) markCutByDeadline(err)
      throw err
    }
  }
  const pageSize = Math.min(
    ROSTER_PAGE_SIZE_MAX,
    Math.max(ROSTER_PAGE_SIZE_MIN, Math.floor(opts.pageSize ?? ROSTER_PAGE_SIZE_MAX)),
  )
  const firstUrl = (select: string) =>
    `${base}/users?${new URLSearchParams({
      $select: `${select},assignedLicenses`,
      $expand: `manager($select=${ROSTER_MANAGER_SELECT})`,
      $top: String(pageSize),
    }).toString()}`
  // why(security): the token goes only to the directory's own address.
  const ownLink = (link: string): string => {
    if (!link.startsWith(`${base}/`)) throw new Error('The directory returned a next-page link outside its own address.')
    return link
  }
  const progress = opts.progress ?? { pages: 0, users: 0 }
  const entries: DirectoryRosterEntry[] = []
  let pages = 0
  let slowestMs = 0
  let link: string | null = opts.resumeFrom != null ? ownLink(opts.resumeFrom) : null
  for (;;) {
    if (link != null && call.deadline !== undefined && call.deadline - Date.now() < slowestMs) {
      return { entries, pages, nextLink: link }
    }
    const started = Date.now()
    let page: { value?: GraphRosterUser[]; '@odata.nextLink'?: string }
    try {
      page = link == null ? await withSelectDegradation((select) => getPage(firstUrl(select))) : await getPage(link)
    } catch (err) {
      if (link != null && wasCutByDeadline(err)) return { entries, pages, nextLink: link }
      throw err
    }
    slowestMs = Math.max(slowestMs, Date.now() - started)
    if (!Array.isArray(page.value)) throw new Error('The directory returned a page with no list of users.')
    for (const u of page.value) {
      if (!u?.id) throw new Error('The directory returned a user with no id.')
      entries.push(toRosterEntry(u))
    }
    pages += 1
    progress.pages = pages
    progress.users = entries.length
    const next = page['@odata.nextLink']
    if (!next) return { entries, pages }
    link = ownLink(next)
    if (pages >= ROSTER_MAX_PAGES) throw new Error(`The directory read did not end after ${ROSTER_MAX_PAGES} pages.`)
  }
}

export async function getDirectoryUserByMailOrUpn(email: string): Promise<DirectoryUser | null> {
  try {
    return await getDirectoryUserByMailOrUpnStrict(email)
  } catch {
    return null
  }
}

// why(provider): strict lookup throws on any failure but a real absence; reading a throttled Graph as not in the directory would place a person on the global bucket.
export async function getDirectoryUserByMailOrUpnStrict(
  email: string,
  call: GraphCallOptions = {},
): Promise<DirectoryUser | null> {
  const e = email.trim().toLowerCase()
  if (!e || !e.includes('@')) return null
  if (!isRealGraph()) {
    const hits = MOCK_DIRECTORY.filter((u) => u.email.toLowerCase() === e && !isGuestUpn(u.userPrincipalName))
    return hits.length === 1 ? hits[0]! : null
  }
  const lit = e.replace(/'/g, "''")
  const mkParams = (select: string) =>
    new URLSearchParams({
      $filter: `mail eq '${lit}' or userPrincipalName eq '${lit}'`,
      $select: select,
      $top: '2',
    })
  let json: { value: GraphUser[] }
  try {
    json = await withSelectDegradation((select) =>
      graphGet<{ value: GraphUser[] }>('/users', mkParams(select), true, call),
    )
  } catch (err) {
    if (isGraphNotFound(err)) return null
    throw err
  }
  const rows = (json.value ?? []).filter((u) => !(u.userPrincipalName ?? '').toUpperCase().includes('#EXT#'))
  return rows.length === 1 ? toDirectoryUser(rows[0]!) : null
}

const MOCK_MANAGER_EDGES: Record<string, { oid: string; email: string }> = {
  'dir-oid-0001': { oid: 'dir-oid-0003', email: 'mei.lin@example.com' },
  'dir-oid-0006': { oid: 'dir-oid-0003', email: 'mei.lin@example.com' },
  'dir-oid-0003': { oid: 'dir-oid-0005', email: 'nadia.haddad@example.com' },
}

// why(provider): only a 404 means no manager; any other error propagates so a transient miss is never cached as top-of-chart.
export async function getUserManager(
  oid: string,
  call: GraphCallOptions = {},
): Promise<{ oid: string; email: string | null; name: string | null } | null> {
  if (!isRealGraph()) {
    const edge = MOCK_MANAGER_EDGES[oid]
    return edge ? { ...edge, name: null } : null
  }
  const search = new URLSearchParams({ $select: 'id,mail,userPrincipalName,displayName' })
  try {
    const u = await graphGet<{ id?: string; mail?: string | null; userPrincipalName?: string | null; displayName?: string | null }>(
      `/users/${encodeURIComponent(oid)}/manager`,
      search,
      false,
      call,
    )
    if (!u || !u.id) return null
    const email = (u.mail ?? u.userPrincipalName ?? '').toLowerCase() || null
    return { oid: u.id, email, name: u.displayName || null }
  } catch (err) {
    if (isGraphNotFound(err)) return null
    throw err
  }
}

export async function getDirectoryUserByOid(oid: string): Promise<DirectoryUser | null> {
  try {
    return await getDirectoryUserByOidStrict(oid)
  } catch {
    return null
  }
}

export async function getDirectoryUserByOidStrict(
  oid: string,
  call: GraphCallOptions = {},
): Promise<DirectoryUser | null> {
  if (!isRealGraph()) {
    const hit = MOCK_DIRECTORY.find((u) => u.oid === oid) ?? null
    return hit && !isGuestUpn(hit.userPrincipalName) ? hit : null
  }
  let u: GraphUser
  try {
    u = await withSelectDegradation((select) =>
      graphGet<GraphUser>(`/users/${encodeURIComponent(oid)}`, new URLSearchParams({ $select: select }), false, call),
    )
  } catch (err) {
    if (isGraphNotFound(err)) return null
    throw err
  }
  if (!u || !u.id) return null
  if (isGuestUpn(u.userPrincipalName)) return null
  return toDirectoryUser(u)
}
