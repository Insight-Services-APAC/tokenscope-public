import { z } from 'zod'

export const PREVIEW_FEATURES = ['m365-copilot', 'ai-budget'] as const
export type PreviewFeature = (typeof PREVIEW_FEATURES)[number]

export function isPreviewFeature(v: string): v is PreviewFeature {
  return (PREVIEW_FEATURES as readonly string[]).includes(v)
}

export function parseOfferedPreviews(raw: string | undefined | null): PreviewFeature[] {
  if (!raw) return []
  const names = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return PREVIEW_FEATURES.filter((f) => names.includes(f))
}

export type PreviewSwitches = Record<PreviewFeature, boolean>

export const ALL_OFF: PreviewSwitches = { 'm365-copilot': false, 'ai-budget': false }

export function onFeatures(switches: PreviewSwitches): PreviewFeature[] {
  return PREVIEW_FEATURES.filter((f) => switches[f])
}

export const PreviewFeaturesBody = z
  .object({
    'm365-copilot': z.boolean().optional(),
    'ai-budget': z.boolean().optional(),
  })
  .strict()
export type PreviewFeaturesBody = z.infer<typeof PreviewFeaturesBody>
