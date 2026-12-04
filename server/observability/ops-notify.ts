// why(security): the ntfy topic URL is the credential; log host, status and error names only, never the URL or a response body.
import { consola } from 'consola'
import type { OpsAlertPayload } from '../../shared/ops-alert/conditions'
import { classifyDeployEnv, isDemoCapableEnv } from '../../shared/env/deploy-env'

export type OpsNotifyKind = 'alert' | 'reminder' | 'recovered'

export interface OpsNotifyResult {
  delivered: boolean
  status: number | null
  disabled: boolean
}

export type OpsNotifyFn = (payload: OpsAlertPayload, kind: OpsNotifyKind) => Promise<OpsNotifyResult>

export function opsAlertNtfyUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.NUXT_OPS_ALERT_NTFY_URL ?? '').trim()
}

const NTFY_TIMEOUT_MS = 5_000

export function ntfyTitle(payload: OpsAlertPayload, kind: OpsNotifyKind): string {
  const label = kind === 'recovered' ? 'recovered' : payload.severity
  return `TokenScope ${payload.env.toUpperCase()} ${label}: ${payload.condition}`
}

export function ntfyPriority(payload: OpsAlertPayload, kind: OpsNotifyKind): string {
  return kind !== 'recovered' && payload.severity === 'critical' ? 'urgent' : 'default'
}

export async function sendOpsNotification(
  payload: OpsAlertPayload,
  kind: OpsNotifyKind,
  opts: { url?: string; timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<OpsNotifyResult> {
  const url = (opts.url ?? opsAlertNtfyUrl()).trim()
  if (!url) return { delivered: false, status: null, disabled: true }

  let host: string
  try {
    const parsed = new URL(url)
    host = parsed.host
    // why(security): the topic URL is the credential, so plain http is refused outside local and sandbox.
    const env = classifyDeployEnv({ deployEnv: process.env.NUXT_DEPLOY_ENV, nodeEnv: process.env.NODE_ENV })
    const ok = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isDemoCapableEnv(env))
    if (!ok) {
      consola.error(`[ops-notify] channel URL host=${host} must be https — condition=${payload.condition} not sent`)
      return { delivered: false, status: null, disabled: false }
    }
  } catch {
    consola.error(`[ops-notify] channel URL is malformed — condition=${payload.condition} not sent`)
    return { delivered: false, status: null, disabled: false }
  }

  const body = [
    `condition: ${payload.condition}`,
    `severity: ${payload.severity}`,
    `env: ${payload.env}`,
    `ts: ${payload.ts}`,
    ...(payload.count !== undefined ? [`count: ${payload.count}`] : []),
  ].join('\n')

  const doFetch = opts.fetchFn ?? fetch
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        Title: ntfyTitle(payload, kind),
        Priority: ntfyPriority(payload, kind),
      },
      body,
      // why(security): a redirect could carry the topic and alert to a plain-http address, so it counts as a failed delivery.
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? NTFY_TIMEOUT_MS),
    })
    await res.arrayBuffer().catch(() => undefined)
    const delivered = res.ok
    if (!delivered) {
      consola.warn(`[ops-notify] ntfy POST failed host=${host} status=${res.status} condition=${payload.condition}`)
    }
    return { delivered, status: res.status, disabled: false }
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error'
    consola.warn(`[ops-notify] ntfy POST errored host=${host} error=${name} condition=${payload.condition}`)
    return { delivered: false, status: null, disabled: false }
  }
}
