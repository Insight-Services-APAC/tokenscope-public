import { z } from 'zod'
import { toolLabel } from '../usage/surface'
import { githubSurfaceAdapter } from '../usage/github-surface'
import { microsoftSurfaceAdapter } from '../usage/microsoft-surface'

export const DEVICE_NAME_MAX = 40

// why(security): control and format characters (bidi overrides, zero-width) are refused so a name cannot pose as another device.
const SAFE = /^[\p{L}\p{M}\p{N}\p{P}\p{Zs}\p{S}]*$/u

export function codePointLength(s: string): number {
  return [...s].length
}

export const DeviceRenameBody = z.object({
  name: z
    .string()
    .nullable()
    .transform((v) => {
      const t = (v ?? '').trim()
      return t === '' ? null : t
    })
    .refine((v) => v === null || codePointLength(v) <= DEVICE_NAME_MAX, {
      message: `A device name is at most ${DEVICE_NAME_MAX} characters`,
    })
    .refine((v) => v === null || SAFE.test(v), {
      message: 'A device name cannot contain control or formatting characters',
    }),
})
export type DeviceRenameBody = z.infer<typeof DeviceRenameBody>

const TOOL_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  [...githubSurfaceAdapter.lanes, ...microsoftSurfaceAdapter.lanes].flatMap((l) => l.tools.map((t) => [t, l.label])),
)

export function deviceToolName(tool: string): string {
  return TOOL_LABELS[tool] ?? toolLabel(tool)
}

export function deviceFallbackLabel(tool: string | null | undefined, instanceId: string): string {
  const id = instanceId.slice(0, 8)
  return tool ? `${deviceToolName(tool)} · ${id}` : id
}

export function deviceLabel(d: {
  instance_id: string
  tool?: string | null
  display_name?: string | null
}): string {
  const name = d.display_name?.trim()
  return name ? name : deviceFallbackLabel(d.tool, d.instance_id)
}

export const INSTANCE_STATES = ['sending', 'idle', 'not-in-use', 'cannot-send', 'revoked'] as const
export type InstanceState = (typeof INSTANCE_STATES)[number]

export const INSTANCE_STATE_LABEL: Record<InstanceState, string> = {
  sending: 'Sending',
  idle: 'Idle',
  'not-in-use': 'Not in use',
  'cannot-send': 'Cannot send',
  revoked: 'Revoked',
}

export const INSTANCE_STATE_BADGE: Record<InstanceState, 'rag-green' | 'neutral' | 'rag-amber' | 'hunger'> = {
  sending: 'rag-green',
  idle: 'neutral',
  'not-in-use': 'neutral',
  'cannot-send': 'rag-amber',
  revoked: 'hunger',
}
