import type { H3Event } from 'h3'
import { requirePreviewOn } from '../db/preview-features'
import { withRequestRls } from '../db/request-rls'

export async function requireM365Preview(event: H3Event): Promise<void> {
  await withRequestRls(event, (tx) => requirePreviewOn(tx, 'm365-copilot'))
}
