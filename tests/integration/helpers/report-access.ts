import type { TestDb } from './db'
import { REPORT_ACCESS_PERMISSIONS, type ReportAccessPermission } from '../../../shared/auth/report-visibility'

export async function grantReportAccess(
  client: TestDb['client'],
  teammateId: string,
  ...permissions: ReportAccessPermission[]
): Promise<void> {
  const perms: ReportAccessPermission[] = permissions.length > 0 ? permissions : [...REPORT_ACCESS_PERMISSIONS]
  for (const permission of perms) {
    await client`INSERT INTO report_access_grant (teammate_id, permission, granted_by)
      VALUES (${teammateId}::uuid, ${permission}, NULL)`
  }
}
