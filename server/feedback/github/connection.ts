import { currentServerDeployEnv } from '../../../shared/env/deploy-env'
import { readGithubAppKey } from '../../reconciliation/credentials'
import { GithubAppAuth } from '../../reconciliation/adapters/github-app-auth'
import type { FeedbackSettings } from '../../../shared/schemas/feedback'
import { FeedbackGithub, quickFetch } from './client'
import { GithubProblem, type GithubProblemCode } from './problem'
import { LABEL_COLOURS } from './text'

const CHECKED_FOR_MS = 5 * 60_000
const PEM = /-----BEGIN ([A-Z ]*PRIVATE KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----/

export type FeedbackTarget = Pick<FeedbackSettings, 'repository' | 'app_id'>

// why(provider): secret stores flatten a key: its line breaks become spaces or the two characters \n. The app sign-in code takes base64 of a proper key.
export function appKeyBase64(raw: string): string | null {
  const plain = raw.includes('PRIVATE KEY') ? raw : Buffer.from(raw, 'base64').toString('utf8')
  const m = PEM.exec(plain.replace(/\\r|\\n/g, '\n'))
  if (!m) return null
  const lines = m[2]!.replace(/\s+/g, '').match(/.{1,64}/g)!
  return Buffer.from(`-----BEGIN ${m[1]}-----\n${lines.join('\n')}\n-----END ${m[1]}-----\n`).toString('base64')
}

interface Checked {
  is: string
  auth: GithubAppAuth
  installation: number
  until: number
}
let checked: Checked | null = null

export function forgetConnection(): void {
  checked = null
}

function appOf(appId: string, key: string): GithubAppAuth {
  const pem = appKeyBase64(key)
  if (pem === null) throw new GithubProblem('bad-key')
  try {
    return new GithubAppAuth(appId, pem, quickFetch)
  } catch {
    throw new GithubProblem('bad-key')
  }
}

const BY_STATUS: Record<number, GithubProblemCode> = { 301: 'repository-moved', 307: 'repository-moved', 401: 'key-refused', 403: 'no-permission', 404: 'not-installed' }

async function asApp<T>(call: Promise<T>): Promise<T> {
  try {
    return await call
  } catch (e) {
    const status = (e as { data?: { upstreamStatus?: number } }).data?.upstreamStatus
    if (status === 429) throw new GithubProblem('rate-limited', new Date(Date.now() + CHECKED_FOR_MS))
    throw new GithubProblem(BY_STATUS[status ?? 0] ?? 'unreachable')
  }
}

export async function connect(target: FeedbackTarget, deadlineMs: number, opts: { fresh?: boolean; onlyToLook?: boolean } = {}): Promise<FeedbackGithub> {
  if (currentServerDeployEnv() === 'sandbox') throw new GithubProblem('not-here')
  const { repository, app_id } = target
  if (repository === null) throw new GithubProblem('no-repository')
  const url = new URL(repository)
  if (url.host !== 'github.com') throw new GithubProblem('other-host')
  if (app_id === null) throw new GithubProblem('no-app')
  const key = readGithubAppKey('feedback')?.trim()
  if (!key) throw new GithubProblem('no-key')

  const [owner, name] = url.pathname.slice(1).split('/') as [string, string]
  const path = `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const client = async (auth: GithubAppAuth, installation: number) =>
    new FeedbackGithub({ repository, app_id }, path, await asApp(auth.installationToken(installation)), deadlineMs)
  const is = [path, app_id, key].join('\n')
  if (!opts.fresh && !opts.onlyToLook && checked?.is === is && Date.now() < checked.until) {
    const gh = await client(checked.auth, checked.installation)
    await gh.takesFeedback()
    return gh
  }

  const auth = appOf(app_id, key)
  const { detail, permissions } = await asApp(auth.repoInstallation(owner, name))
  if (detail.status === 'suspended') throw new GithubProblem('suspended')
  if (detail.status === 'different-app') throw new GithubProblem('key-refused')
  if (detail.status !== 'active') throw new GithubProblem('not-installed')
  if (opts.onlyToLook) return client(auth, detail.installationId)
  if (permissions.issues !== 'write') throw new GithubProblem('no-permission')
  const gh = await client(auth, detail.installationId)
  await gh.takesFeedback()
  if (opts.fresh) return gh
  for (const label of Object.keys(LABEL_COLOURS)) await gh.ensureLabel(label)
  checked = { is, auth, installation: detail.installationId, until: Date.now() + CHECKED_FOR_MS }
  return gh
}
