import { z } from 'zod'
import { REPORT_ACCESS_PERMISSIONS } from '../auth/report-visibility'

export const ReportAccessGrantBody = z.object({
  teammate_id: z.string().uuid(),
  permission: z.enum(REPORT_ACCESS_PERMISSIONS),
  expires_at: z.string().datetime({ offset: true }).optional(),
})
export type ReportAccessGrantBody = z.infer<typeof ReportAccessGrantBody>
