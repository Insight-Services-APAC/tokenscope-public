import { createSign, createPrivateKey, type KeyObject } from 'node:crypto'
import { z } from 'zod'
import { createError } from 'h3'
import { consola } from 'consola'
import { resilientFetch } from '../../utils/resilient-fetch'
import { githubApiBase } from './github-api-base'

const APP_API_VERSION = '2026-03-10'

// why(provider): iat is backdated 60 s for clock skew and exp stays under GitHub's 10-minute cap.
const JWT_IAT_SKEW_SEC = 60
const JWT_LIFETIME_SEC = 540
const IAT_REFRESH_SKEW_MS = 5 * 60 * 1000

const DEFAULT_INSTALL_DETAIL_TTL_MS = 60_000

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

const InstallationTokenSchema = z.object({
  token: z.string(),
  expires_at: z.string(),
})

const InstallationSchema = z
  .object({
    id: z.number(),
    app_id: z.number().optional(),
    suspended_at: z.string().nullable().optional(),
  })
  .passthrough()

export type InstallationDetail =
  | { status: 'not-found' }
  | { status: 'suspended'; installationId: number; appId: number | null }
  | { status: 'different-app'; installationId: number; appId: number }
  | { status: 'active'; installationId: number; appId: number | null }

interface CachedToken {
  token: string
  refreshAfter: number
}

interface CachedDetail {
  detail: InstallationDetail
  expiresAt: number
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function decodePem(base64Pem: string): KeyObject {
  let pem: string
  try {
    pem = Buffer.from(base64Pem, 'base64').toString('utf8')
  } catch {
    throw new Error('github-app-auth: App private key is not valid base64')
  }
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem)) {
    throw new Error('github-app-auth: decoded App key is not a PEM private key (missing armour)')
  }
  try {
    return createPrivateKey(pem)
  } catch {
    throw new Error('github-app-auth: App private key failed to parse (crypto.createPrivateKey rejected it)')
  }
}

export class GithubAppAuth {
  private readonly key: KeyObject
  private readonly tokenCache = new Map<number, CachedToken>()
  private readonly tokenInflight = new Map<number, Promise<string>>()
  private readonly detailCache = new Map<string, CachedDetail>()
  private readonly detailInflight = new Map<string, Promise<InstallationDetail>>()

  constructor(
    private readonly appId: string,
    base64Pem: string,
    private readonly fetchImpl: FetchLike = resilientFetch,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly installDetailTtlMs: number = DEFAULT_INSTALL_DETAIL_TTL_MS,
  ) {
    if (!/^\d+$/.test(appId)) {
      throw new Error('github-app-auth: appId must be a numeric GitHub App id')
    }
    this.key = decodePem(base64Pem)
  }

  clearInstallationDetailCache(): void {
    this.detailCache.clear()
  }

  private fail(surface: string, status: number): never {
    throw createError({
      statusCode: 502,
      statusMessage: 'Bad Gateway',
      data: {
        type: 'https://tokenscope.example.com/errors/github-app-upstream',
        title: 'GitHub App auth call failed',
        status: 502,
        detail: `${surface} returned HTTP ${status}`,
      },
    })
  }

  private appJwt(): string {
    const now = Math.floor(this.nowMs() / 1000)
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const payload = b64url(
      JSON.stringify({
        iat: now - JWT_IAT_SKEW_SEC,
        exp: now + JWT_LIFETIME_SEC,
        iss: this.appId,
      }),
    )
    const signingInput = `${header}.${payload}`
    const signer = createSign('RSA-SHA256')
    signer.update(signingInput)
    signer.end()
    const signature = b64url(signer.sign(this.key))
    return `${signingInput}.${signature}`
  }

  private appJwtHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.appJwt()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': APP_API_VERSION,
      'User-Agent': 'tokenscope-reconciliation',
    }
  }

  private async resolveInstallationDetail(
    key: string,
    fetchFn: () => Promise<InstallationDetail>,
  ): Promise<InstallationDetail> {
    const cached = this.detailCache.get(key)
    if (cached && this.nowMs() < cached.expiresAt) return cached.detail
    const inflight = this.detailInflight.get(key)
    if (inflight) return inflight
    const p = fetchFn()
      .then((detail) => {
        this.detailCache.set(key, { detail, expiresAt: this.nowMs() + this.installDetailTtlMs })
        this.detailInflight.delete(key)
        return detail
      })
      .catch((err) => {
        this.detailCache.delete(key)
        this.detailInflight.delete(key)
        throw err
      })
    this.detailInflight.set(key, p)
    return p
  }

  async orgInstallationDetail(org: string): Promise<InstallationDetail> {
    return this.resolveInstallationDetail(`org:${org}`, async () => {
      const res = await this.fetchImpl(`${githubApiBase()}/orgs/${encodeURIComponent(org)}/installation`, {
        headers: this.appJwtHeaders(),
      })
      if (res.status === 404) return { status: 'not-found' }
      if (!res.ok) this.fail('orgs/{org}/installation', res.status)
      const inst = InstallationSchema.parse(await res.json())
      const appId = inst.app_id ?? null
      if (appId !== null && Number(this.appId) !== appId) {
        consola.warn(
          `[github-app-auth] org installation for '${org}' belongs to app_id=${appId}, not our configured appId=${this.appId} — treating as unclassifiable`,
        )
        return { status: 'different-app', installationId: inst.id, appId }
      }
      if (inst.suspended_at) {
        consola.warn(`[github-app-auth] org installation for '${org}' is suspended`)
        return { status: 'suspended', installationId: inst.id, appId }
      }
      return { status: 'active', installationId: inst.id, appId }
    })
  }

  async enterpriseInstallationDetail(slug: string): Promise<InstallationDetail> {
    return this.resolveInstallationDetail(`ent:${slug}`, async () => {
      const res = await this.fetchImpl(`${githubApiBase()}/enterprises/${encodeURIComponent(slug)}/installation`, {
        headers: this.appJwtHeaders(),
      })
      if (res.status === 404) return { status: 'not-found' }
      if (!res.ok) this.fail('enterprises/{slug}/installation', res.status)
      const inst = InstallationSchema.parse(await res.json())
      const appId = inst.app_id ?? null
      if (appId !== null && Number(this.appId) !== appId) {
        consola.warn(
          `[github-app-auth] enterprise installation for '${slug}' belongs to app_id=${appId}, not our configured appId=${this.appId} — treating as unclassifiable`,
        )
        return { status: 'different-app', installationId: inst.id, appId }
      }
      if (inst.suspended_at) {
        consola.warn(`[github-app-auth] enterprise installation for '${slug}' is suspended`)
        return { status: 'suspended', installationId: inst.id, appId }
      }
      return { status: 'active', installationId: inst.id, appId }
    })
  }

  async orgInstallationId(org: string): Promise<number | null> {
    const detail = await this.orgInstallationDetail(org)
    return detail.status === 'active' ? detail.installationId : null
  }

  async enterpriseInstallationId(slug: string): Promise<number | null> {
    const detail = await this.enterpriseInstallationDetail(slug)
    return detail.status === 'active' ? detail.installationId : null
  }

  async installationToken(installationId: number): Promise<string> {
    const cached = this.tokenCache.get(installationId)
    if (cached && this.nowMs() < cached.refreshAfter) return cached.token
    const inflight = this.tokenInflight.get(installationId)
    if (inflight) return inflight

    const p = (async () => {
      const res = await this.fetchImpl(`${githubApiBase()}/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: this.appJwtHeaders(),
      })
      if (!res.ok) this.fail('app/installations/{id}/access_tokens', res.status)
      const body = InstallationTokenSchema.parse(await res.json())
      const expiresMs = Date.parse(body.expires_at)
      const refreshAfter = Number.isFinite(expiresMs) ? expiresMs - IAT_REFRESH_SKEW_MS : 0
      this.tokenCache.set(installationId, { token: body.token, refreshAfter })
      return body.token
    })().finally(() => this.tokenInflight.delete(installationId))
    this.tokenInflight.set(installationId, p)
    return p
  }
}
